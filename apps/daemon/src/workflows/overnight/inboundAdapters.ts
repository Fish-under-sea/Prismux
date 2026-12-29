import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";
import type { InboundMediaAttachment } from "@prismux/protocol";
import {
  MAX_EMAIL_ATTACHMENTS,
  MAX_EMAIL_FILE_BYTES,
  MAX_EMAIL_IMAGE_BYTES,
  decodeBase64Url,
  decodeBase64UrlToBuffer,
  decodeRfc2047EncodedWords,
  inferEmailAttachmentKind,
  normalizeEmailAddressList,
  parseRawRfc822Email,
} from "./emailParser.js";
import type {
  FactoryInboundMode,
  GmailOAuth2Config,
  ImapIdleConfig,
  InboundEmailMessage,
  MailInboundAdapter,
  MailInboundPollResult,
} from "./types.js";

interface GmailMessagePayloadPart {
  mimeType?: string;
  filename?: string;
  headers?: Array<{ name?: string; value?: string }>;
  body?: { data?: string; attachmentId?: string; size?: number };
  parts?: GmailMessagePayloadPart[];
}

interface GmailApiMessage {
  id?: string;
  historyId?: string;
  internalDate?: string;
  labelIds?: string[];
  payload?: GmailMessagePayloadPart;
}

interface PendingGmailAttachmentRef {
  readonly attachmentId?: string;
  readonly inlineData?: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly sizeBytes?: number;
  readonly contentId?: string;
}

function extractGmailParts(
  part: GmailMessagePayloadPart | undefined,
  collector: {
    text?: string;
    html?: string;
    pendingAttachments: PendingGmailAttachmentRef[];
  },
): void {
  if (part === undefined) {
    return;
  }
  const mime = (part.mimeType ?? "").toLowerCase();
  const partHeaders = new Map<string, string>();
  for (const h of part.headers ?? []) {
    if (typeof h.name === "string" && typeof h.value === "string") {
      partHeaders.set(h.name.toLowerCase(), h.value);
    }
  }
  const contentId = partHeaders.get("content-id")?.replace(/^<|>$/g, "").trim();
  const filename =
    typeof part.filename === "string" ? decodeRfc2047EncodedWords(part.filename.trim()) : "";
  const isAttachmentPart =
    Boolean(part.body?.attachmentId) ||
    filename.length > 0 ||
    (Boolean(contentId) && !mime.startsWith("text/") && !mime.startsWith("multipart/"));

  if (isAttachmentPart && !mime.startsWith("multipart/")) {
    const ext =
      mime
        .split("/")[1]
        ?.replace(/[^a-z0-9]/gi, "")
        .slice(0, 8) || "bin";
    collector.pendingAttachments.push({
      ...(part.body?.attachmentId ? { attachmentId: part.body.attachmentId } : {}),
      ...(part.body?.data ? { inlineData: part.body.data } : {}),
      filename: filename || (contentId ? `cid-${contentId}.${ext}` : `gmail-attachment.${ext}`),
      mimeType: mime || "application/octet-stream",
      ...(typeof part.body?.size === "number" ? { sizeBytes: part.body.size } : {}),
      ...(contentId ? { contentId } : {}),
    });
  } else if (part.body?.data !== undefined) {
    const decoded = decodeBase64Url(part.body.data);
    if (mime === "text/plain" && collector.text === undefined) {
      collector.text = decoded;
    } else if (mime === "text/html" && collector.html === undefined) {
      collector.html = decoded;
    } else if (collector.text === undefined && !mime.startsWith("multipart/")) {
      collector.text = decoded;
    }
  }
  if (Array.isArray(part.parts)) {
    for (const child of part.parts) {
      extractGmailParts(child, collector);
    }
  }
}

async function convertGmailApiMessageWithAttachments(
  msg: GmailApiMessage,
  options?: {
    readonly apiBase?: string;
    readonly headers?: Record<string, string>;
    readonly fetchImpl?: typeof fetch;
  },
): Promise<InboundEmailMessage> {
  const headerMap = new Map<string, string>();
  for (const h of msg.payload?.headers ?? []) {
    if (typeof h.name === "string" && typeof h.value === "string") {
      headerMap.set(h.name.toLowerCase(), h.value);
    }
  }

  const bodies: {
    text?: string;
    html?: string;
    pendingAttachments: PendingGmailAttachmentRef[];
  } = { pendingAttachments: [] };
  extractGmailParts(msg.payload, bodies);

  const attachments: InboundMediaAttachment[] = [];
  for (const ref of bodies.pendingAttachments.slice(0, MAX_EMAIL_ATTACHMENTS)) {
    const kind = inferEmailAttachmentKind(ref.mimeType);
    const maxBytes = kind === "image" ? MAX_EMAIL_IMAGE_BYTES : MAX_EMAIL_FILE_BYTES;
    if (ref.sizeBytes !== undefined && ref.sizeBytes > maxBytes) {
      continue;
    }
    let buf: Buffer | null = null;
    if (ref.inlineData) {
      buf = decodeBase64UrlToBuffer(ref.inlineData);
    } else if (ref.attachmentId && msg.id && options?.apiBase && options.fetchImpl) {
      try {
        const attRes = await options.fetchImpl(
          `${options.apiBase}/users/me/messages/${encodeURIComponent(msg.id)}/attachments/${encodeURIComponent(ref.attachmentId)}`,
          { headers: options.headers },
        );
        if (attRes.ok) {
          const attJson = (await attRes.json()) as { data?: string };
          if (typeof attJson.data === "string" && attJson.data.length > 0) {
            buf = decodeBase64UrlToBuffer(attJson.data);
          }
        }
      } catch {
        // Non-fatal attachment fetch error
      }
    }
    if (buf !== null && buf.byteLength > 0 && buf.byteLength <= maxBytes) {
      attachments.push({
        kind,
        name: ref.filename,
        mimeType: ref.mimeType,
        sizeBytes: buf.byteLength,
        base64: buf.toString("base64"),
        ...(ref.contentId ? { caption: `内嵌资源 cid:${ref.contentId}` } : {}),
      });
    }
  }

  const internalDateMs = msg.internalDate !== undefined ? Number(msg.internalDate) : Number.NaN;

  return {
    messageId: headerMap.get("message-id") ?? msg.id ?? NodeCrypto.randomUUID(),
    from: decodeRfc2047EncodedWords(headerMap.get("from") ?? ""),
    to: normalizeEmailAddressList(headerMap.get("to")).map((addr) =>
      decodeRfc2047EncodedWords(addr),
    ),
    cc: normalizeEmailAddressList(headerMap.get("cc")).map((addr) =>
      decodeRfc2047EncodedWords(addr),
    ),
    subject: decodeRfc2047EncodedWords(headerMap.get("subject") ?? ""),
    ...(bodies.text !== undefined ? { textBody: bodies.text } : {}),
    ...(bodies.html !== undefined ? { htmlBody: bodies.html } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(msg.labelIds !== undefined ? { labels: [...msg.labelIds] } : {}),
    receivedAt: Number.isFinite(internalDateMs) ? internalDateMs : Date.now(),
    ...(msg.historyId !== undefined ? { historyId: msg.historyId } : {}),
  };
}

/**
 * Gmail OAuth2 inbound adapter with `historyId` incremental cursor tracking.
 */
export class GmailOAuth2InboundAdapter implements MailInboundAdapter {
  readonly mode: FactoryInboundMode = "gmail-oauth2";
  private readonly config: GmailOAuth2Config;
  private readonly acknowledgedMessageIds = new Set<string>();
  private historyId: string | undefined;
  private accessToken: string | undefined;
  private accessTokenExpiresAt = 0;

  constructor(config: GmailOAuth2Config) {
    this.config = config;
    this.historyId = config.initialHistoryId;
    this.accessToken = config.accessToken;
    if (config.accessToken !== undefined && config.accessToken.length > 0) {
      this.accessTokenExpiresAt = Date.now() + 300_000;
    }
  }

  getHistoryId(): string | undefined {
    return this.historyId;
  }

  setHistoryId(historyId: string): void {
    this.historyId = historyId;
  }

  private async ensureAccessToken(): Promise<string> {
    if (
      this.accessToken !== undefined &&
      this.accessToken.length > 0 &&
      Date.now() < this.accessTokenExpiresAt - 15_000
    ) {
      return this.accessToken;
    }

    if (this.config.historyFetcher !== undefined && this.config.tokenUrl === undefined) {
      return this.accessToken ?? "";
    }

    const fetchImpl = this.config.fetchFn ?? fetch;
    const tokenUrl = this.config.tokenUrl ?? "https://oauth2.googleapis.com/token";
    const body = new URLSearchParams({
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
      refresh_token: this.config.refreshToken,
      grant_type: "refresh_token",
    });

    const res = await fetchImpl(tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    if (!res.ok) {
      throw new Error(`Gmail OAuth2 token refresh failed with HTTP ${res.status}`);
    }
    const json = (await res.json()) as {
      access_token?: string;
      expires_in?: number;
    };
    if (typeof json.access_token !== "string" || json.access_token.length === 0) {
      throw new Error("Gmail OAuth2 token response missing access_token.");
    }
    this.accessToken = json.access_token;
    const ttlSec = typeof json.expires_in === "number" ? json.expires_in : 3600;
    this.accessTokenExpiresAt = Date.now() + ttlSec * 1000;
    return this.accessToken;
  }

  private updateHistoryCursor(
    explicitHistoryId: string | undefined,
    messages: ReadonlyArray<InboundEmailMessage>,
  ): void {
    let best = explicitHistoryId ?? this.historyId;
    for (const msg of messages) {
      if (msg.historyId === undefined || msg.historyId.trim().length === 0) {
        continue;
      }
      if (best === undefined) {
        best = msg.historyId;
      } else {
        const bestNum = Number(best);
        const msgNum = Number(msg.historyId);
        if (Number.isFinite(bestNum) && Number.isFinite(msgNum)) {
          if (msgNum > bestNum) {
            best = msg.historyId;
          }
        } else if (msg.historyId > best) {
          best = msg.historyId;
        }
      }
    }
    this.historyId = best;
  }

  async pollIncremental(cursor?: string): Promise<MailInboundPollResult> {
    const effectiveCursor = cursor ?? this.historyId;
    const accessToken = await this.ensureAccessToken();

    if (this.config.historyFetcher !== undefined) {
      const result = await this.config.historyFetcher({
        ...(effectiveCursor !== undefined ? { startHistoryId: effectiveCursor } : {}),
        accessToken,
        userEmail: this.config.userEmail,
      });
      this.updateHistoryCursor(result.historyId, result.messages);
      return {
        messages: result.messages,
        ...(this.historyId !== undefined ? { nextCursor: this.historyId } : {}),
      };
    }

    const fetchImpl = this.config.fetchFn ?? fetch;
    const apiBase = (this.config.apiBaseUrl ?? "https://gmail.googleapis.com/gmail/v1").replace(
      /\/+$/,
      "",
    );
    const headers = { Authorization: `Bearer ${accessToken}` };

    const messageIds = new Set<string>();
    let latestHistoryId = effectiveCursor;

    if (effectiveCursor !== undefined && effectiveCursor.length > 0) {
      const historyUrl = `${apiBase}/users/me/history?startHistoryId=${encodeURIComponent(effectiveCursor)}&historyTypes=messageAdded`;
      const historyRes = await fetchImpl(historyUrl, { headers });
      if (historyRes.status === 404) {
        // Cursor expired; fall through to list fallback below.
        latestHistoryId = undefined;
      } else if (!historyRes.ok) {
        throw new Error(`Gmail history poll failed with HTTP ${historyRes.status}`);
      } else {
        const payload = (await historyRes.json()) as {
          historyId?: string;
          history?: Array<{
            messagesAdded?: Array<{ message?: { id?: string } }>;
          }>;
        };
        if (payload.historyId !== undefined) {
          latestHistoryId = payload.historyId;
        }
        for (const item of payload.history ?? []) {
          for (const added of item.messagesAdded ?? []) {
            if (typeof added.message?.id === "string") {
              messageIds.add(added.message.id);
            }
          }
        }
      }
    }

    if (latestHistoryId === undefined) {
      const fallbackQuery = this.config.includeAllInbox
        ? "in:inbox"
        : "+factory OR #factory OR [Idea]";
      const listUrl = `${apiBase}/users/me/messages?maxResults=25&q=${encodeURIComponent(fallbackQuery)}`;
      const listRes = await fetchImpl(listUrl, { headers });
      if (!listRes.ok) {
        throw new Error(`Gmail messages list failed with HTTP ${listRes.status}`);
      }
      const listJson = (await listRes.json()) as {
        messages?: Array<{ id?: string }>;
      };
      for (const entry of listJson.messages ?? []) {
        if (typeof entry.id === "string") {
          messageIds.add(entry.id);
        }
      }
    }

    const messages: InboundEmailMessage[] = [];
    for (const id of messageIds) {
      const msgRes = await fetchImpl(
        `${apiBase}/users/me/messages/${encodeURIComponent(id)}?format=full`,
        { headers },
      );
      if (!msgRes.ok) {
        continue;
      }
      const rawMsg = (await msgRes.json()) as GmailApiMessage;
      messages.push(
        await convertGmailApiMessageWithAttachments(rawMsg, {
          apiBase,
          headers,
          fetchImpl,
        }),
      );
    }

    this.updateHistoryCursor(latestHistoryId, messages);
    return {
      messages,
      ...(this.historyId !== undefined ? { nextCursor: this.historyId } : {}),
    };
  }

  async acknowledgeProcessed(messageId: string): Promise<void> {
    this.acknowledgedMessageIds.add(messageId);
  }

  getAcknowledgedMessageIds(): string[] {
    return [...this.acknowledgedMessageIds];
  }
}

function escapeImapString(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

/**
 * Minimal IMAP IDLE / incremental UID inbound adapter over TLS/TCP or custom handlers.
 */
export class ImapIdleInboundAdapter implements MailInboundAdapter {
  readonly mode: FactoryInboundMode = "imap";
  private readonly config: ImapIdleConfig;
  private readonly acknowledgedMessageIds = new Set<string>();
  private lastUid: number | undefined;
  private activeStopper: (() => Promise<void> | void) | undefined;

  constructor(config: ImapIdleConfig) {
    this.config = config;
    this.lastUid = config.initialUid;
  }

  getLastUid(): number | undefined {
    return this.lastUid;
  }

  setLastUid(uid: number): void {
    this.lastUid = uid;
  }

  private advanceUid(
    explicitNextUid: number | undefined,
    messages: ReadonlyArray<InboundEmailMessage>,
  ): void {
    let best = explicitNextUid ?? this.lastUid;
    for (const msg of messages) {
      if (msg.uid !== undefined && (best === undefined || msg.uid > best)) {
        best = msg.uid;
      }
    }
    this.lastUid = best;
  }

  async pollIncremental(cursor?: string): Promise<MailInboundPollResult> {
    const parsedCursor =
      cursor !== undefined && /^\d+$/.test(cursor) ? Number.parseInt(cursor, 10) : undefined;
    const effectiveUid = parsedCursor ?? this.lastUid;
    const mailbox = this.config.mailbox ?? "INBOX";

    if (this.config.pollHandler !== undefined) {
      const result = await this.config.pollHandler({
        ...(effectiveUid !== undefined ? { lastUid: effectiveUid } : {}),
        mailbox,
      });
      this.advanceUid(result.nextUid, result.messages);
      return {
        messages: result.messages,
        ...(this.lastUid !== undefined ? { nextCursor: String(this.lastUid) } : {}),
      };
    }

    const messages = await this.fetchViaImapSocket(mailbox, effectiveUid);
    this.advanceUid(undefined, messages);
    return {
      messages,
      ...(this.lastUid !== undefined ? { nextCursor: String(this.lastUid) } : {}),
    };
  }

  async startIdle(
    onMessage: (message: InboundEmailMessage) => Promise<void> | void,
  ): Promise<() => Promise<void>> {
    await this.stopIdle();

    if (this.config.idleHandler !== undefined) {
      const innerStop = await this.config.idleHandler(onMessage);
      const stopper = async () => {
        await innerStop();
        if (this.activeStopper === stopper) {
          this.activeStopper = undefined;
        }
      };
      this.activeStopper = stopper;
      return stopper;
    }

    let stopped = false;
    const intervalMs = Math.max(100, this.config.idlePollFallbackMs ?? 15_000);
    const timer = setInterval(() => {
      if (stopped) {
        return;
      }
      void this.pollIncremental()
        .then(async (res) => {
          for (const msg of res.messages) {
            if (stopped) {
              break;
            }
            await onMessage(msg);
          }
        })
        .catch(() => {
          // Swallow transient idle poll errors; next tick will retry.
        });
    }, intervalMs);
    timer.unref();

    const stopper = async () => {
      stopped = true;
      clearInterval(timer);
      if (this.activeStopper === stopper) {
        this.activeStopper = undefined;
      }
    };
    this.activeStopper = stopper;
    return stopper;
  }

  async stopIdle(): Promise<void> {
    if (this.activeStopper !== undefined) {
      const fn = this.activeStopper;
      this.activeStopper = undefined;
      await fn();
    }
  }

  async acknowledgeProcessed(messageId: string): Promise<void> {
    this.acknowledgedMessageIds.add(messageId);
  }

  getAcknowledgedMessageIds(): string[] {
    return [...this.acknowledgedMessageIds];
  }

  private async fetchViaImapSocket(
    mailbox: string,
    sinceUid: number | undefined,
  ): Promise<InboundEmailMessage[]> {
    const timeoutMs = this.config.connectTimeoutMs ?? 10_000;
    const useTls = this.config.secure !== false;

    const socket: NodeNet.Socket | NodeTls.TLSSocket = await new Promise(
      (resolveSocket, rejectSocket) => {
        const s = useTls
          ? NodeTls.connect({
              host: this.config.host,
              port: this.config.port,
              servername: this.config.host,
            })
          : NodeNet.connect({
              host: this.config.host,
              port: this.config.port,
            });

        const timer = setTimeout(() => {
          s.destroy();
          rejectSocket(new Error("IMAP connection timed out."));
        }, timeoutMs);

        const onError = (err: Error) => {
          clearTimeout(timer);
          rejectSocket(err);
        };

        s.once("error", onError);
        s.once(useTls ? "secureConnect" : "connect", () => {
          clearTimeout(timer);
          s.off("error", onError);
          resolveSocket(s);
        });
      },
    );

    let buffer = "";
    const waiters: Array<() => void> = [];
    const notify = () => {
      while (waiters.length > 0) {
        const fn = waiters.shift();
        fn?.();
      }
    };
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      notify();
    });
    socket.on("close", notify);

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

    const readUntilTagged = async (tag: string): Promise<string> => {
      const start = Date.now();
      const pattern = new RegExp(`(?:^|\\r?\\n)${tag} (OK|NO|BAD)[^\\r\\n]*\\r?\\n`);
      while (!pattern.test(buffer)) {
        if (socket.destroyed || socket.closed) {
          throw new Error(`IMAP socket closed while waiting for tag ${tag}`);
        }
        const remaining = timeoutMs - (Date.now() - start);
        if (remaining <= 0) {
          throw new Error(`IMAP command ${tag} timed out.`);
        }
        await waitForData(remaining);
      }
      const match = pattern.exec(buffer)!;
      const endIdx = match.index + match[0].length;
      const chunk = buffer.slice(0, endIdx);
      buffer = buffer.slice(endIdx);
      if (match[1] !== "OK") {
        throw new Error(`IMAP command ${tag} failed: ${match[0].trim()}`);
      }
      return chunk;
    };

    const readGreeting = async (): Promise<void> => {
      const start = Date.now();
      while (!/\r?\n/.test(buffer)) {
        const remaining = timeoutMs - (Date.now() - start);
        if (socket.destroyed || remaining <= 0) {
          throw new Error("IMAP greeting timed out.");
        }
        await waitForData(remaining);
      }
      const nlIdx = buffer.indexOf("\n");
      buffer = buffer.slice(nlIdx + 1);
    };

    let seq = 0;
    const sendCommand = async (cmd: string): Promise<string> => {
      const tag = `A${++seq}`;
      socket.write(`${tag} ${cmd}\r\n`);
      return readUntilTagged(tag);
    };

    try {
      await readGreeting();
      await sendCommand(
        `LOGIN ${escapeImapString(this.config.username)} ${escapeImapString(this.config.password)}`,
      );
      await sendCommand(`SELECT ${escapeImapString(mailbox)}`);

      const searchCmd =
        sinceUid !== undefined ? `UID SEARCH UID ${sinceUid + 1}:*` : "UID SEARCH ALL";
      const searchResp = await sendCommand(searchCmd);
      const searchLine = searchResp.split(/\r?\n/).find((l) => l.startsWith("* SEARCH"));
      const uids = (searchLine ?? "")
        .replace("* SEARCH", "")
        .trim()
        .split(/\s+/)
        .filter((s) => /^\d+$/.test(s))
        .map((s) => Number.parseInt(s, 10))
        .filter((uid) => sinceUid === undefined || uid > sinceUid);

      const results: InboundEmailMessage[] = [];
      for (const uid of uids) {
        const fetchResp = await sendCommand(`UID FETCH ${uid} (UID BODY.PEEK[])`);
        const literalMatch = /\{(\d+)\}\r?\n/.exec(fetchResp);
        if (literalMatch !== null) {
          const byteCount = Number.parseInt(literalMatch[1]!, 10);
          const bodyStart = literalMatch.index + literalMatch[0].length;
          const rawMsg = fetchResp.slice(bodyStart, bodyStart + byteCount);
          results.push(parseRawRfc822Email(rawMsg, { uid }));
        }
      }

      try {
        await sendCommand("LOGOUT");
      } catch {
        // Ignore logout errors.
      }
      return results;
    } finally {
      socket.destroy();
    }
  }
}
