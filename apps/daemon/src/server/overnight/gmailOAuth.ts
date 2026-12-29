import * as NodeCrypto from "node:crypto";
import { BRAND, type CallerScope } from "@prismux/protocol";
import { escapeHtml, type OutboundMailReceipt } from "../../workflows/OvernightFactory.js";
import { BusinessRouteError, isPlainRecord } from "../business/errors.js";
import { buildRfc2822MimeMessage } from "./mimeAndSmtp.js";
import { assertOwnerChief } from "./presetsAndConfig.js";
import {
  OAUTH_STATE_TTL_MS,
  type OvernightConfigSnapshot,
  type OvernightCredentialHandle,
  type OvernightFactoryPersistedConfig,
  type OvernightGmailOAuthCallbackResult,
  type OvernightGmailOAuthStartResult,
  type OutboundMailPayloadWithAttachments,
  type PendingGmailOAuthSession,
  type ResolvedOvernightSecrets,
} from "./types.js";

export function createPkceChallenge(verifier: string): string {
  return NodeCrypto.createHash("sha256")
    .update(verifier, "utf8")
    .digest("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

export function renderOAuthCallbackHtml(options: {
  ok: boolean;
  title: string;
  detail: string;
}): string {
  const badgeColor = options.ok ? "#16a34a" : "#dc2626";
  const badgeBg = options.ok ? "#dcfce7" : "#fee2e2";
  return [
    "<!doctype html>",
    '<html lang="zh-CN">',
    "<head>",
    '<meta charset="utf-8">',
    `<title>${escapeHtml(options.title)} · ${escapeHtml(BRAND.appName)}</title>`,
    "</head>",
    "<body style=\"margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0f172a;color:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',sans-serif;padding:24px;\">",
    '<div style="max-width:440px;width:100%;background:#1e293b;border:1px solid rgba(255,255,255,0.12);border-radius:16px;padding:24px;box-shadow:0 20px 50px rgba(0,0,0,0.45);text-align:center;">',
    `<div style="display:inline-block;padding:4px 12px;border-radius:999px;background:${badgeBg};color:${badgeColor};font-size:12px;font-weight:700;margin-bottom:12px;">${options.ok ? "Gmail OAuth2 绑定成功" : "Gmail OAuth2 绑定失败"}</div>`,
    `<h1 style="margin:0 0 8px 0;font-size:18px;color:#ffffff;">${escapeHtml(options.title)}</h1>`,
    `<p style="margin:0 0 18px 0;font-size:13px;line-height:1.6;color:#cbd5e1;">${escapeHtml(options.detail)}</p>`,
    '<p style="margin:0;font-size:12px;color:#94a3b8;">你现在可以关闭此浏览器标签页并返回 Prismux 设置页。</p>',
    "</div>",
    "</body>",
    "</html>",
  ].join("\n");
}

export async function refreshGmailAccessToken(
  fetchImpl: typeof fetch,
  clientId: string,
  clientSecret: string,
  refreshToken: string,
): Promise<{ accessToken: string; scope?: string }> {
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  });
  const res = await fetchImpl("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    if (/invalid_grant/i.test(errText)) {
      throw new Error(
        "Gmail Refresh Token 已失效或已被撤销（invalid_grant），请点击「解除绑定」后重新完成浏览器授权。",
      );
    }
    if (/invalid_client/i.test(errText)) {
      throw new Error(
        "Google OAuth Client ID 或 Client Secret 无效（invalid_client），请核对凭据后重试。",
      );
    }
    throw new Error(
      `Gmail OAuth Token 刷新失败 (HTTP ${res.status})${errText ? `：${errText.slice(0, 160)}` : ""}`,
    );
  }
  const json = (await res.json()) as { access_token?: string; scope?: string };
  if (!json.access_token) {
    throw new Error("Gmail Token 响应缺少 access_token。");
  }
  return {
    accessToken: json.access_token,
    ...(typeof json.scope === "string" && json.scope.trim().length > 0
      ? { scope: json.scope.trim() }
      : {}),
  };
}

export async function sendViaGmailApi(
  fetchImpl: typeof fetch,
  now: () => number,
  accessToken: string,
  fromAddress: string,
  fromName: string,
  payload: OutboundMailPayloadWithAttachments,
): Promise<OutboundMailReceipt> {
  const messageId = `prismux-${Date.now()}-${NodeCrypto.randomUUID().slice(0, 8)}@prismux.local`;
  const mime = buildRfc2822MimeMessage({
    fromAddress,
    fromName,
    to: payload.to,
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
  const rawB64Url = Buffer.from(mime, "utf8")
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
  const res = await fetchImpl("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ raw: rawB64Url }),
  });
  if (!res.ok) {
    throw new Error(`Gmail API 发信失败 (HTTP ${res.status})`);
  }
  const json = (await res.json().catch(() => ({}))) as { id?: string };
  return {
    messageId: json.id ?? messageId,
    acceptedAt: now(),
    provider: "gmail-oauth2",
  };
}

export interface GmailOAuthControllerDeps {
  readonly getConfig: () => OvernightFactoryPersistedConfig;
  readonly persistConfigAndFlush: () => Promise<void>;
  readonly openCredentials: () => OvernightCredentialHandle | undefined;
  readonly readSecrets: () => Promise<ResolvedOvernightSecrets>;
  readonly getConfigSnapshot: (trustedCallerScope: CallerScope) => Promise<OvernightConfigSnapshot>;
  readonly onConfigChanged: (() => void) | undefined;
  readonly fetchFn: typeof fetch | undefined;
  readonly now: () => number;
}

export class GmailOAuthController {
  private readonly deps: GmailOAuthControllerDeps;
  private readonly pendingOAuth = new Map<string, PendingGmailOAuthSession>();

  constructor(deps: GmailOAuthControllerDeps) {
    this.deps = deps;
  }

  purgeExpiredStates(): void {
    const now = this.deps.now();
    for (const [key, session] of this.pendingOAuth.entries()) {
      if (session.expiresAt <= now) {
        this.pendingOAuth.delete(key);
      }
    }
  }

  hasPendingStates(): boolean {
    return this.pendingOAuth.size > 0;
  }

  clearPendingStates(): void {
    this.pendingOAuth.clear();
  }

  async startGmailOAuth(
    rawBody: unknown,
    trustedCallerScope: CallerScope,
    daemonOrigin: string,
  ): Promise<OvernightGmailOAuthStartResult> {
    assertOwnerChief(trustedCallerScope, "/v1/overnight/oauth/gmail/start");
    this.purgeExpiredStates();

    const config = this.deps.getConfig();
    const body = isPlainRecord(rawBody) ? rawBody : {};
    const storedSecrets = await this.deps.readSecrets();
    const clientId =
      typeof body["clientId"] === "string" && body["clientId"].trim().length > 0
        ? body["clientId"].trim()
        : config.gmail.clientId;
    const clientSecret =
      typeof body["clientSecret"] === "string" && body["clientSecret"].trim().length > 0
        ? body["clientSecret"].trim()
        : (storedSecrets.gmailClientSecret ?? "");
    const defaultRedirect = `${daemonOrigin.replace(/\/+$/, "")}/v1/overnight/oauth/gmail/callback`;
    const redirectUri =
      typeof body["redirectUri"] === "string" && body["redirectUri"].trim().length > 0
        ? body["redirectUri"].trim()
        : config.gmail.redirectUri || defaultRedirect;

    if (!clientId) {
      throw new BusinessRouteError(
        400,
        "GMAIL_CLIENT_ID_MISSING",
        "请先填写 Google OAuth Client ID 后再启动 Gmail 授权绑定。",
      );
    }
    if (!clientSecret) {
      throw new BusinessRouteError(
        400,
        "GMAIL_CLIENT_SECRET_MISSING",
        "请先填写并保存 Google OAuth Client Secret 后再启动 Gmail 授权绑定。",
      );
    }

    // Persist clientId / redirectUri & seal clientSecret if freshly passed
    const credHandle = this.deps.openCredentials();
    if (
      typeof body["clientSecret"] === "string" &&
      body["clientSecret"].trim().length > 0 &&
      credHandle
    ) {
      await credHandle.set("gmail.clientSecret", body["clientSecret"].trim());
    }
    config.gmail.clientId = clientId;
    config.gmail.redirectUri = redirectUri;
    await this.deps.persistConfigAndFlush();

    const state = NodeCrypto.randomBytes(24).toString("base64url");
    const codeVerifier = NodeCrypto.randomBytes(32).toString("base64url");
    const codeChallenge = createPkceChallenge(codeVerifier);
    const createdAt = this.deps.now();
    const expiresAt = createdAt + OAUTH_STATE_TTL_MS;

    this.pendingOAuth.set(state, {
      state,
      codeVerifier,
      clientId,
      clientSecret,
      redirectUri,
      createdAt,
      expiresAt,
    });

    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: [
        "https://www.googleapis.com/auth/gmail.modify",
        "https://www.googleapis.com/auth/gmail.send",
        "https://www.googleapis.com/auth/userinfo.email",
      ].join(" "),
      access_type: "offline",
      prompt: "consent",
      state,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    });

    return {
      ok: true,
      authUrl: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
      state,
      redirectUri,
      expiresAt,
    };
  }

  /**
   * Handles Google's OAuth2 browser redirect callback (`GET /v1/overnight/oauth/gmail/callback`).
   * Authenticated by the one-time cryptographic `state` generated in `startGmailOAuth`.
   */
  async handleGmailOAuthCallback(
    searchParams: URLSearchParams,
  ): Promise<OvernightGmailOAuthCallbackResult> {
    this.purgeExpiredStates();
    const errorParam = searchParams.get("error")?.trim();
    const state = searchParams.get("state")?.trim() ?? "";
    const code = searchParams.get("code")?.trim() ?? "";

    if (errorParam) {
      if (state) this.pendingOAuth.delete(state);
      return {
        statusCode: 400,
        ok: false,
        message: `Google OAuth 授权被拒绝：${errorParam}`,
        html: renderOAuthCallbackHtml({
          ok: false,
          title: "授权已取消或被拒绝",
          detail: `Google 返回错误：${errorParam}`,
        }),
      };
    }

    const session = this.pendingOAuth.get(state);
    if (!session) {
      return {
        statusCode: 400,
        ok: false,
        message: "无效或已过期的 OAuth state 参数，请重新在 Prismux 中发起绑定。",
        html: renderOAuthCallbackHtml({
          ok: false,
          title: "授权会话已过期",
          detail: "请返回 Prismux「夜间工场与邮箱」页面重新点击「一键浏览器登录绑定 Gmail」。",
        }),
      };
    }
    this.pendingOAuth.delete(state);

    if (!code) {
      return {
        statusCode: 400,
        ok: false,
        message: "回调缺少 authorization code。",
        html: renderOAuthCallbackHtml({
          ok: false,
          title: "缺少授权码",
          detail: "回调 URL 中未包含有效的 code 参数。",
        }),
      };
    }

    const fetchImpl = this.deps.fetchFn ?? fetch;
    const config = this.deps.getConfig();
    try {
      const tokenBody = new URLSearchParams({
        code,
        client_id: session.clientId,
        client_secret: session.clientSecret,
        redirect_uri: session.redirectUri,
        grant_type: "authorization_code",
        code_verifier: session.codeVerifier,
      });

      const tokenRes = await fetchImpl("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: tokenBody.toString(),
      });

      if (!tokenRes.ok) {
        const errText = await tokenRes.text().catch(() => "");
        return {
          statusCode: 502,
          ok: false,
          message: `换取 Gmail Token 失败 (HTTP ${tokenRes.status})`,
          html: renderOAuthCallbackHtml({
            ok: false,
            title: "换取访问令牌失败",
            detail: `Google Token 接口返回 HTTP ${tokenRes.status}${errText ? `：${errText.slice(0, 180)}` : ""}`,
          }),
        };
      }

      const tokenJson = (await tokenRes.json()) as {
        access_token?: string;
        refresh_token?: string;
      };
      const accessToken = tokenJson.access_token ?? "";
      const refreshToken = tokenJson.refresh_token ?? "";
      if (!accessToken) {
        return {
          statusCode: 502,
          ok: false,
          message: "Google Token 响应缺少 access_token。",
          html: renderOAuthCallbackHtml({
            ok: false,
            title: "令牌响应异常",
            detail: "Google 未返回有效的 access_token。",
          }),
        };
      }

      // Fetch Gmail profile address
      let boundEmail = config.gmail.boundEmail;
      try {
        const profileRes = await fetchImpl(
          "https://gmail.googleapis.com/gmail/v1/users/me/profile",
          {
            headers: { Authorization: `Bearer ${accessToken}` },
          },
        );
        if (profileRes.ok) {
          const profile = (await profileRes.json()) as {
            emailAddress?: string;
            historyId?: string;
          };
          if (typeof profile.emailAddress === "string" && profile.emailAddress.trim()) {
            boundEmail = profile.emailAddress.trim();
          }
          if (typeof profile.historyId === "string" && profile.historyId.trim()) {
            config.gmail.lastHistoryId = profile.historyId.trim();
          }
        }
      } catch {
        // Fallback to userinfo if Gmail profile call fails
        try {
          const infoRes = await fetchImpl("https://www.googleapis.com/oauth2/v2/userinfo", {
            headers: { Authorization: `Bearer ${accessToken}` },
          });
          if (infoRes.ok) {
            const info = (await infoRes.json()) as { email?: string };
            if (typeof info.email === "string" && info.email.trim()) {
              boundEmail = info.email.trim();
            }
          }
        } catch {
          // ignore
        }
      }

      const credHandle = this.deps.openCredentials();
      if (credHandle) {
        await credHandle.set("gmail.accessToken", accessToken);
        if (refreshToken) {
          await credHandle.set("gmail.refreshToken", refreshToken);
        }
      }

      config.mode = "gmail-oauth2";
      config.emailProvider = "gmail_oauth2";
      config.gmail.boundEmail = boundEmail;
      config.gmail.connected = true;
      config.gmail.connectedAt = this.deps.now();
      if (boundEmail && config.strategy.allowedSenders.length === 0) {
        config.strategy.allowedSenders = [boundEmail.toLowerCase()];
      }
      await this.deps.persistConfigAndFlush();
      this.deps.onConfigChanged?.();

      return {
        statusCode: 200,
        ok: true,
        boundEmail,
        message: `Gmail 账号 ${boundEmail || "(已授权)"} 绑定成功，Refresh Token 已加密密封保存。`,
        html: renderOAuthCallbackHtml({
          ok: true,
          title: `已绑定 ${boundEmail || "Gmail 账号"}`,
          detail:
            "OAuth 凭据已加密保存至 ~/.prismux/credentials/overnight-factory.enc（权限 0600）。",
        }),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        statusCode: 500,
        ok: false,
        message: `Gmail OAuth 回调处理失败：${msg}`,
        html: renderOAuthCallbackHtml({
          ok: false,
          title: "绑定过程发生错误",
          detail: msg,
        }),
      };
    }
  }

  async disconnectGmail(trustedCallerScope: CallerScope): Promise<OvernightConfigSnapshot> {
    assertOwnerChief(trustedCallerScope, "/v1/overnight/oauth/gmail/disconnect");
    const credHandle = this.deps.openCredentials();
    if (credHandle) {
      await credHandle.delete("gmail.refreshToken");
      await credHandle.delete("gmail.accessToken");
    }
    const config = this.deps.getConfig();
    config.gmail.connected = false;
    config.gmail.connectedAt = null;
    config.gmail.boundEmail = "";
    delete config.gmail.lastHistoryId;
    await this.deps.persistConfigAndFlush();
    this.deps.onConfigChanged?.();
    return this.deps.getConfigSnapshot(trustedCallerScope);
  }
}
