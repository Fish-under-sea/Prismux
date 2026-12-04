import {
  isOneBotActionUnsupportedError,
  type OneBotActionResponse,
  type OneBotImplementation,
  type OneBotWsBridge
} from "./onebot.js";

export interface OneBotGroupListEntry {
  groupId: string;
  groupName: string;
  memberCount: number;
  maxMemberCount: number;
}

export interface OneBotGroupNoticeEntry {
  noticeId: string;
  senderId?: string;
  publishTime?: number;
  content: string;
}

export interface OneBotEssenceEntry {
  messageId: string;
  senderNick?: string;
  content: string;
}

export interface OneBotCapabilitySnapshot {
  probed: boolean;
  probedAt: number | null;
  implementation: OneBotImplementation;
  supportedActions: string[];
  blacklistedActions: string[];
  supports: {
    groupNotice: boolean;
    groupAdmin: boolean;
    reaction: boolean;
    inputStatus: boolean;
    markRead: boolean;
    poke: boolean;
    essence: boolean;
    customFace: boolean;
    groupList: boolean;
  };
}

export interface OneBotActionCaller {
  isConnected(): boolean;
  callAction<TData = unknown>(
    action: string,
    params?: Record<string, unknown>,
    timeoutMs?: number
  ): Promise<OneBotActionResponse<TData>>;
}

const CORE_ONEBOT_ACTIONS = new Set([
  "send_private_msg",
  "send_group_msg",
  "get_group_list",
  "get_login_info"
]);

function normalizeSupportedActionList(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return Array.from(
      new Set(
        raw
          .map((item) => (typeof item === "string" ? item.trim() : ""))
          .filter((item) => item.length > 0)
      )
    ).sort();
  }
  if (typeof raw === "object" && raw !== null) {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj["actions"])) {
      return normalizeSupportedActionList(obj["actions"]);
    }
    if (Array.isArray(obj["supported_actions"])) {
      return normalizeSupportedActionList(obj["supported_actions"]);
    }
  }
  return [];
}

/**
 * Multi-backend OneBot v11 capability adapter covering NeroNet, NapCatQQ, SnowLuma,
 * and Lagrange.Core. Probes `get_supported_actions` dynamically and silently blacklists
 * any action returning retcode 1404 / `NERONET_ACTION_DISABLED` for the active connection.
 */
export class OneBotCapabilityAdapter {
  private supportedSet = new Set<string>();
  private readonly blacklistedSet = new Set<string>();
  private probed = false;
  private probedAt: number | null = null;
  private implementation: OneBotImplementation;

  constructor(implementation: OneBotImplementation = "neronet") {
    this.implementation = implementation;
  }

  setImplementation(implementation: OneBotImplementation): void {
    this.implementation = implementation;
  }

  resetForNewConnection(): void {
    this.supportedSet.clear();
    this.blacklistedSet.clear();
    this.probed = false;
    this.probedAt = null;
  }

  isBlacklisted(action: string): boolean {
    return this.blacklistedSet.has(action);
  }

  hasAction(action: string): boolean {
    if (this.blacklistedSet.has(action)) {
      return false;
    }
    if (!this.probed) {
      return true;
    }
    return this.supportedSet.has(action);
  }

  async probe(bridge: OneBotActionCaller | OneBotWsBridge | null): Promise<OneBotCapabilitySnapshot> {
    if (!bridge || !bridge.isConnected()) {
      return this.getSnapshot();
    }
    try {
      const res = await bridge.callAction("get_supported_actions", {}, 5_000);
      if (res.retcode === 0 && res.status !== "failed") {
        const list = normalizeSupportedActionList(res.data);
        if (list.length > 0) {
          this.supportedSet = new Set(list);
          this.probed = true;
          this.probedAt = Date.now();
        }
      }
    } catch {
      // Backend may not implement `get_supported_actions`; keep dynamic 1404 learning.
    }
    return this.getSnapshot();
  }

  getSnapshot(): OneBotCapabilitySnapshot {
    const can = (actions: readonly string[]): boolean =>
      actions.some((a) => !this.blacklistedSet.has(a) && (!this.probed || this.supportedSet.has(a)));

    return {
      probed: this.probed,
      probedAt: this.probedAt,
      implementation: this.implementation,
      supportedActions: Array.from(this.supportedSet).sort(),
      blacklistedActions: Array.from(this.blacklistedSet).sort(),
      supports: {
        groupNotice: can(["_send_group_notice", "_get_group_notice"]),
        groupAdmin: can(["set_group_ban", "set_group_whole_ban", "set_group_card"]),
        reaction: can(["set_group_reaction", "set_msg_emoji_like"]),
        inputStatus: can(["set_input_status"]),
        markRead: can(["mark_private_msg_as_read", "mark_group_msg_as_read", "mark_msg_as_read"]),
        poke: can(["group_poke", "friend_poke"]),
        essence: can(["get_essence_msg_list"]),
        customFace: can(["fetch_custom_face", "send_custom_face"]),
        groupList: can(["get_group_list"])
      }
    };
  }

  private async safeCall<TData = unknown>(
    bridge: OneBotActionCaller | null,
    action: string,
    params: Record<string, unknown>,
    timeoutMs = 8_000
  ): Promise<{ ok: boolean; unsupported?: boolean; response?: OneBotActionResponse<TData>; error?: string }> {
    if (!bridge || !bridge.isConnected()) {
      return { ok: false, error: "OneBot WebSocket 未连接" };
    }
    if (this.blacklistedSet.has(action)) {
      return { ok: false, unsupported: true, error: `Action "${action}" blacklisted for current connection.` };
    }
    if (this.probed && !CORE_ONEBOT_ACTIONS.has(action) && !this.supportedSet.has(action)) {
      return { ok: false, unsupported: true, error: `Action "${action}" not advertised by backend.` };
    }
    try {
      const res = await bridge.callAction<TData>(action, params, timeoutMs);
      if (isOneBotActionUnsupportedError(res)) {
        this.blacklistedSet.add(action);
        this.supportedSet.delete(action);
        return {
          ok: false,
          unsupported: true,
          response: res,
          error: res.wording ?? res.message ?? `Action "${action}" unsupported (${res.retcode}).`
        };
      }
      if (res.retcode !== 0 || res.status === "failed") {
        return {
          ok: false,
          response: res,
          error: res.wording ?? res.message ?? `OneBot retcode=${res.retcode}`
        };
      }
      return { ok: true, response: res };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async reactToGroupMessage(
    bridge: OneBotActionCaller | null,
    groupId: string,
    messageId: string | number,
    emojiCode: string
  ): Promise<{ ok: boolean; actionUsed?: string; unsupported?: boolean; error?: string }> {
    const cleanCode = emojiCode.trim();
    if (!cleanCode) {
      return { ok: false, error: "Empty emoji code." };
    }
    const order =
      this.implementation === "neronet"
        ? (["set_group_reaction", "set_msg_emoji_like"] as const)
        : (["set_msg_emoji_like", "set_group_reaction"] as const);

    for (const action of order) {
      const params =
        action === "set_group_reaction"
          ? { group_id: groupId, message_id: messageId, code: cleanCode, is_add: true }
          : { message_id: messageId, emoji_id: cleanCode, set: true };
      const res = await this.safeCall(bridge, action, params, 5_000);
      if (res.ok) {
        return { ok: true, actionUsed: action };
      }
      if (!res.unsupported) {
        return { ok: false, actionUsed: action, error: res.error };
      }
    }
    return { ok: false, unsupported: true, error: "Backend does not support emoji reactions." };
  }

  async setInputStatus(
    bridge: OneBotActionCaller | null,
    userId: string,
    eventType = 1
  ): Promise<{ ok: boolean; unsupported?: boolean }> {
    const res = await this.safeCall(
      bridge,
      "set_input_status",
      { user_id: userId, event_type: eventType },
      3_000
    );
    return { ok: res.ok, unsupported: res.unsupported };
  }

  async markAsRead(
    bridge: OneBotActionCaller | null,
    input: { messageType: "private" | "group"; userId?: string; groupId?: string; messageId?: string | number }
  ): Promise<{ ok: boolean; unsupported?: boolean }> {
    if (input.messageType === "private" && input.userId) {
      const res = await this.safeCall(
        bridge,
        "mark_private_msg_as_read",
        { user_id: input.userId },
        3_000
      );
      if (res.ok || !res.unsupported) {
        return { ok: res.ok, unsupported: res.unsupported };
      }
    }
    if (input.messageType === "group" && input.groupId) {
      const res = await this.safeCall(
        bridge,
        "mark_group_msg_as_read",
        { group_id: input.groupId },
        3_000
      );
      if (res.ok || !res.unsupported) {
        return { ok: res.ok, unsupported: res.unsupported };
      }
    }
    if (input.messageId !== undefined) {
      const fallback = await this.safeCall(
        bridge,
        "mark_msg_as_read",
        { message_id: input.messageId },
        3_000
      );
      return { ok: fallback.ok, unsupported: fallback.unsupported };
    }
    return { ok: false, unsupported: true };
  }

  async sendPoke(
    bridge: OneBotActionCaller | null,
    input: { groupId?: string; userId: string }
  ): Promise<{ ok: boolean; unsupported?: boolean; error?: string }> {
    if (input.groupId) {
      const res = await this.safeCall(
        bridge,
        "group_poke",
        { group_id: input.groupId, user_id: input.userId },
        5_000
      );
      return { ok: res.ok, unsupported: res.unsupported, error: res.error };
    }
    const res = await this.safeCall(bridge, "friend_poke", { user_id: input.userId }, 5_000);
    return { ok: res.ok, unsupported: res.unsupported, error: res.error };
  }

  async listGroups(bridge: OneBotActionCaller | null): Promise<{
    ok: boolean;
    groups: OneBotGroupListEntry[];
    error?: string;
  }> {
    const res = await this.safeCall<unknown[]>(bridge, "get_group_list", {}, 8_000);
    if (!res.ok) {
      return { ok: false, groups: [], error: res.error };
    }
    const rawList = Array.isArray(res.response?.data) ? res.response.data : [];
    const groups: OneBotGroupListEntry[] = [];
    for (const item of rawList) {
      if (typeof item !== "object" || item === null) continue;
      const rec = item as Record<string, unknown>;
      const groupId =
        rec["group_id"] !== undefined && rec["group_id"] !== null ? String(rec["group_id"]).trim() : "";
      if (!groupId) continue;
      groups.push({
        groupId,
        groupName: typeof rec["group_name"] === "string" ? rec["group_name"].trim() : `群 ${groupId}`,
        memberCount: typeof rec["member_count"] === "number" ? rec["member_count"] : 0,
        maxMemberCount: typeof rec["max_member_count"] === "number" ? rec["max_member_count"] : 0
      });
    }
    return { ok: true, groups };
  }

  async listGroupNotices(
    bridge: OneBotActionCaller | null,
    groupId: string
  ): Promise<{ ok: boolean; unsupported?: boolean; notices: OneBotGroupNoticeEntry[]; error?: string }> {
    const res = await this.safeCall<unknown[]>(bridge, "_get_group_notice", { group_id: groupId }, 8_000);
    if (!res.ok) {
      return { ok: false, unsupported: res.unsupported, notices: [], error: res.error };
    }
    const rawList = Array.isArray(res.response?.data) ? res.response.data : [];
    const notices: OneBotGroupNoticeEntry[] = [];
    for (const item of rawList) {
      if (typeof item !== "object" || item === null) continue;
      const rec = item as Record<string, unknown>;
      const noticeId = String(rec["notice_id"] ?? rec["fid"] ?? rec["id"] ?? "").trim();
      const msgObj =
        typeof rec["message"] === "object" && rec["message"] !== null
          ? (rec["message"] as Record<string, unknown>)
          : null;
      const content = String(
        rec["content"] ?? msgObj?.["text"] ?? rec["text"] ?? ""
      ).trim();
      if (!content) continue;
      notices.push({
        noticeId: noticeId || `notice-${notices.length + 1}`,
        senderId:
          rec["sender_id"] !== undefined && rec["sender_id"] !== null
            ? String(rec["sender_id"])
            : undefined,
        publishTime:
          typeof rec["publish_time"] === "number"
            ? rec["publish_time"]
            : typeof rec["pubt"] === "number"
              ? rec["pubt"]
              : undefined,
        content
      });
    }
    return { ok: true, notices };
  }

  async sendGroupNotice(
    bridge: OneBotActionCaller | null,
    groupId: string,
    content: string
  ): Promise<{ ok: boolean; unsupported?: boolean; noticeId?: string; error?: string }> {
    const clean = content.trim();
    if (!clean) {
      return { ok: false, error: "群公告正文不能为空" };
    }
    const res = await this.safeCall<Record<string, unknown>>(
      bridge,
      "_send_group_notice",
      { group_id: groupId, content: clean },
      8_000
    );
    if (!res.ok) {
      return { ok: false, unsupported: res.unsupported, error: res.error };
    }
    const data = res.response?.data;
    const noticeId =
      data && typeof data === "object" && (data["notice_id"] || data["fid"] || data["id"])
        ? String(data["notice_id"] ?? data["fid"] ?? data["id"])
        : undefined;
    return { ok: true, noticeId };
  }

  async deleteGroupNotice(
    bridge: OneBotActionCaller | null,
    groupId: string,
    noticeId: string
  ): Promise<{ ok: boolean; unsupported?: boolean; error?: string }> {
    const res = await this.safeCall(
      bridge,
      "_del_group_notice",
      { group_id: groupId, notice_id: noticeId },
      8_000
    );
    return { ok: res.ok, unsupported: res.unsupported, error: res.error };
  }

  async listEssenceMessages(
    bridge: OneBotActionCaller | null,
    groupId: string
  ): Promise<{ ok: boolean; unsupported?: boolean; items: OneBotEssenceEntry[]; error?: string }> {
    const res = await this.safeCall<unknown[]>(
      bridge,
      "get_essence_msg_list",
      { group_id: groupId },
      8_000
    );
    if (!res.ok) {
      return { ok: false, unsupported: res.unsupported, items: [], error: res.error };
    }
    const rawList = Array.isArray(res.response?.data) ? res.response.data : [];
    const items: OneBotEssenceEntry[] = [];
    for (const item of rawList) {
      if (typeof item !== "object" || item === null) continue;
      const rec = item as Record<string, unknown>;
      const rawContent = rec["content"];
      let content = "";
      if (typeof rawContent === "string") {
        content = rawContent.trim();
      } else if (Array.isArray(rawContent)) {
        content = rawContent
          .map((seg) => {
            if (typeof seg === "object" && seg !== null) {
              const s = seg as Record<string, unknown>;
              const data =
                typeof s["data"] === "object" && s["data"] !== null
                  ? (s["data"] as Record<string, unknown>)
                  : null;
              return typeof data?.["text"] === "string" ? data["text"] : "";
            }
            return "";
          })
          .join("")
          .trim();
      }
      if (!content) continue;
      items.push({
        messageId: String(rec["message_id"] ?? rec["msg_seq"] ?? items.length + 1),
        senderNick: typeof rec["sender_nick"] === "string" ? rec["sender_nick"] : undefined,
        content
      });
    }
    return { ok: true, items };
  }

  async fetchCustomFaces(
    bridge: OneBotActionCaller | null,
    count = 48
  ): Promise<{ ok: boolean; unsupported?: boolean; urls: string[]; error?: string }> {
    const res = await this.safeCall<unknown>(
      bridge,
      "fetch_custom_face",
      { count: Math.max(1, Math.min(200, Math.floor(count))) },
      8_000
    );
    if (!res.ok) {
      return { ok: false, unsupported: res.unsupported, urls: [], error: res.error };
    }
    const data = res.response?.data;
    const rawList = Array.isArray(data)
      ? data
      : typeof data === "object" && data !== null && Array.isArray((data as Record<string, unknown>)["urls"])
        ? ((data as Record<string, unknown>)["urls"] as unknown[])
        : [];
    const urls = rawList
      .map((entry) => {
        if (typeof entry === "string") return entry.trim();
        if (typeof entry === "object" && entry !== null) {
          const obj = entry as Record<string, unknown>;
          return String(obj["url"] ?? obj["file"] ?? "").trim();
        }
        return "";
      })
      .filter((u) => /^https?:\/\//i.test(u));
    return { ok: true, urls: Array.from(new Set(urls)) };
  }

  async getImage(
    bridge: OneBotActionCaller | null,
    file: string
  ): Promise<{
    ok: boolean;
    unsupported?: boolean;
    url?: string;
    file?: string;
    base64?: string;
    fileName?: string;
    fileSize?: number;
    error?: string;
  }> {
    const res = await this.safeCall<Record<string, unknown>>(bridge, "get_image", { file }, 10_000);
    if (!res.ok) {
      return { ok: false, unsupported: res.unsupported, error: res.error };
    }
    const data = res.response?.data ?? {};
    return {
      ok: true,
      url: typeof data["url"] === "string" ? data["url"] : undefined,
      file: typeof data["file"] === "string" ? data["file"] : undefined,
      base64: typeof data["base64"] === "string" ? data["base64"] : undefined,
      fileName: typeof data["file_name"] === "string" ? data["file_name"] : undefined,
      fileSize: typeof data["file_size"] === "number" ? data["file_size"] : undefined
    };
  }

  async getFile(
    bridge: OneBotActionCaller | null,
    fileOrId: string
  ): Promise<{
    ok: boolean;
    unsupported?: boolean;
    url?: string;
    file?: string;
    base64?: string;
    fileName?: string;
    fileSize?: number;
    error?: string;
  }> {
    const res = await this.safeCall<Record<string, unknown>>(
      bridge,
      "get_file",
      { file_id: fileOrId, file: fileOrId },
      12_000
    );
    if (!res.ok) {
      return { ok: false, unsupported: res.unsupported, error: res.error };
    }
    const data = res.response?.data ?? {};
    return {
      ok: true,
      url: typeof data["url"] === "string" ? data["url"] : undefined,
      file: typeof data["file"] === "string" ? data["file"] : undefined,
      base64: typeof data["base64"] === "string" ? data["base64"] : undefined,
      fileName: typeof data["file_name"] === "string" ? data["file_name"] : undefined,
      fileSize: typeof data["file_size"] === "number" ? data["file_size"] : undefined
    };
  }

  async getPrivateFileUrl(
    bridge: OneBotActionCaller | null,
    fileId: string
  ): Promise<{ ok: boolean; unsupported?: boolean; url?: string; error?: string }> {
    const res = await this.safeCall<Record<string, unknown>>(
      bridge,
      "get_private_file_url",
      { file_id: fileId },
      10_000
    );
    if (!res.ok) {
      return { ok: false, unsupported: res.unsupported, error: res.error };
    }
    const data = res.response?.data ?? {};
    return { ok: true, url: typeof data["url"] === "string" ? data["url"] : undefined };
  }

  async getGroupFileUrl(
    bridge: OneBotActionCaller | null,
    groupId: string,
    fileId: string,
    busid?: string
  ): Promise<{ ok: boolean; unsupported?: boolean; url?: string; error?: string }> {
    const res = await this.safeCall<Record<string, unknown>>(
      bridge,
      "get_group_file_url",
      {
        group_id: groupId,
        file_id: fileId,
        ...(busid ? { busid: Number.isFinite(Number(busid)) ? Number(busid) : busid } : {})
      },
      10_000
    );
    if (!res.ok) {
      return { ok: false, unsupported: res.unsupported, error: res.error };
    }
    const data = res.response?.data ?? {};
    return { ok: true, url: typeof data["url"] === "string" ? data["url"] : undefined };
  }

  async getRecord(
    bridge: OneBotActionCaller | null,
    file: string,
    outFormat = "mp3"
  ): Promise<{
    ok: boolean;
    unsupported?: boolean;
    url?: string;
    file?: string;
    base64?: string;
    error?: string;
  }> {
    const res = await this.safeCall<Record<string, unknown>>(
      bridge,
      "get_record",
      { file, out_format: outFormat },
      10_000
    );
    if (!res.ok) {
      return { ok: false, unsupported: res.unsupported, error: res.error };
    }
    const data = res.response?.data ?? {};
    return {
      ok: true,
      url: typeof data["url"] === "string" ? data["url"] : undefined,
      file: typeof data["file"] === "string" ? data["file"] : undefined,
      base64: typeof data["base64"] === "string" ? data["base64"] : undefined
    };
  }
}
