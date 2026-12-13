import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { writeFileAtomicSync } from "./version.js";

export type QqGroupFeedDirection = "inbound" | "outbound";

export type QqGroupFeedInboundOutcome =
  | "pending"
  | "replied"
  | "playful_refusal"
  | "skipped_not_allowed"
  | "skipped_no_trigger"
  | "skipped_cooldown"
  | "skipped_quiet_hours"
  | "skipped_blacklisted_bot"
  | "skipped_stale_cancel"
  | "skipped_rate_limit"
  | "silent"
  | "error";

export type QqGroupFeedOutboundOrigin =
  | "auto_group_sandbox"
  | "owner_chief_async"
  | "playful_refusal"
  | "manual_desktop";

export interface QqGroupFeedEntry {
  readonly id: string;
  readonly groupId: string;
  readonly groupName?: string;
  readonly timestamp: number;
  readonly direction: QqGroupFeedDirection;
  readonly messageId?: string;
  readonly senderId: string;
  readonly senderName: string;
  readonly senderRole?: "owner" | "admin" | "member" | "bot";
  readonly isOwner: boolean;
  readonly text: string;
  readonly mediaTags?: readonly string[];
  readonly mentionsBot?: boolean;
  readonly quotedFromBot?: boolean;
  readonly replyToMessageId?: string;
  readonly outcome?: QqGroupFeedInboundOutcome;
  readonly triggerReason?: string;
  readonly origin?: QqGroupFeedOutboundOrigin;
  readonly deliveryMode?: string;
  readonly segmentCount?: number;
  readonly detail?: string;
}

export interface QqGroupFeedGroupSummary {
  readonly groupId: string;
  readonly groupName?: string;
  readonly authorized: boolean;
  readonly messageCount: number;
  readonly repliedCount: number;
  readonly lastMessageAt: number | null;
  readonly lastReplyAt: number | null;
  readonly lastDirection: QqGroupFeedDirection | null;
  readonly lastSenderName: string | null;
  readonly lastPreview: string | null;
}

export type QqGroupFeedFilter = "all" | "replies" | "skipped";

export interface QqGroupFeedQueryOptions {
  readonly limit?: number;
  readonly filter?: QqGroupFeedFilter;
  readonly beforeTimestamp?: number;
}

const VALID_GROUP_ID_RE = /^\d{5,15}$/;
const MAX_ENTRIES_PER_GROUP = 300;
const COMPACT_TRIGGER_LINES = 420;
const MAX_ENTRY_TEXT_CHARS = 2_000;
const MAX_DETAIL_CHARS = 320;
const FEED_SUBDIR = "group-feed";

function sanitizeFeedText(raw: string, maxChars = MAX_ENTRY_TEXT_CHARS): string {
  const cleaned = raw
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,})\b/g,
      "[凭据已脱敏]",
    )
    .replace(/Bearer\s+[A-Za-z0-9._-]{16,}/gi, "Bearer [已脱敏]")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1))}…`;
}

function isValidGroupId(groupId: string): boolean {
  return VALID_GROUP_ID_RE.test(groupId.trim());
}

/**
 * Per-group structured live chat feed persisted under `<pluginDataDir>/group-feed/<groupId>.jsonl`.
 * Keeps zero runtime `@prismux/*` dependencies and enforces strict groupId validation & ring compaction.
 */
export class GroupFeedStore {
  private readonly feedDir: string | null;
  private readonly entriesByGroup = new Map<string, QqGroupFeedEntry[]>();
  private readonly lineCountByGroup = new Map<string, number>();
  private readonly groupNames = new Map<string, string>();
  private readonly loadedGroups = new Set<string>();
  private readonly dirtyCompactGroups = new Set<string>();
  private compactFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private cachedDiskGroupIds: Set<string> | null = null;
  private cachedDiskGroupIdsAtMs = 0;

  constructor(pluginDataDir?: string) {
    this.feedDir = pluginDataDir ? NodePath.join(pluginDataDir, FEED_SUBDIR) : null;
  }

  /** Immediately flushes any pending debounced group compactions (call on shutdown). */
  flushPendingCompactions(): void {
    if (this.compactFlushTimer !== null) {
      clearTimeout(this.compactFlushTimer);
      this.compactFlushTimer = null;
    }
    if (this.dirtyCompactGroups.size === 0) return;
    for (const gid of this.dirtyCompactGroups) {
      const list = this.entriesByGroup.get(gid);
      if (list) {
        this.persistCompactNow(gid, list);
      }
    }
    this.dirtyCompactGroups.clear();
  }

  setGroupName(groupId: string, groupName: string): void {
    const cleanId = groupId.trim();
    const cleanName = groupName.trim();
    if (!isValidGroupId(cleanId) || !cleanName) return;
    this.groupNames.set(cleanId, cleanName.slice(0, 80));
  }

  syncGroupNames(
    groups: ReadonlyArray<{ readonly groupId: string; readonly groupName?: string }>,
  ): void {
    for (const g of groups) {
      if (g.groupName) {
        this.setGroupName(g.groupId, g.groupName);
      }
    }
  }

  getGroupName(groupId: string): string | undefined {
    return this.groupNames.get(groupId.trim());
  }

  append(
    input: Omit<QqGroupFeedEntry, "id" | "timestamp" | "text" | "detail"> & {
      readonly id?: string;
      readonly timestamp?: number;
      readonly text: string;
      readonly detail?: string;
    },
  ): QqGroupFeedEntry | null {
    const cleanGroupId = input.groupId.trim();
    if (!isValidGroupId(cleanGroupId)) {
      return null;
    }
    this.ensureGroupLoaded(cleanGroupId);

    const resolvedName = input.groupName?.trim() || this.groupNames.get(cleanGroupId);
    if (resolvedName) {
      this.groupNames.set(cleanGroupId, resolvedName.slice(0, 80));
    }

    const entry: QqGroupFeedEntry = {
      id: input.id?.trim() || `gf-${Date.now()}-${NodeCrypto.randomUUID().slice(0, 8)}`,
      groupId: cleanGroupId,
      ...(resolvedName ? { groupName: resolvedName } : {}),
      timestamp:
        typeof input.timestamp === "number" && Number.isFinite(input.timestamp)
          ? input.timestamp
          : Date.now(),
      direction: input.direction,
      ...(input.messageId ? { messageId: input.messageId } : {}),
      senderId: input.senderId.trim(),
      senderName: input.senderName.trim() || (input.direction === "outbound" ? "主秘书" : "群友"),
      ...(input.senderRole ? { senderRole: input.senderRole } : {}),
      isOwner: input.isOwner === true,
      text: sanitizeFeedText(input.text),
      ...(input.mediaTags && input.mediaTags.length > 0
        ? { mediaTags: input.mediaTags.slice(0, 8) }
        : {}),
      ...(input.mentionsBot !== undefined ? { mentionsBot: input.mentionsBot } : {}),
      ...(input.quotedFromBot !== undefined ? { quotedFromBot: input.quotedFromBot } : {}),
      ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
      ...(input.outcome ? { outcome: input.outcome } : {}),
      ...(input.triggerReason ? { triggerReason: input.triggerReason } : {}),
      ...(input.origin ? { origin: input.origin } : {}),
      ...(input.deliveryMode ? { deliveryMode: input.deliveryMode } : {}),
      ...(typeof input.segmentCount === "number" ? { segmentCount: input.segmentCount } : {}),
      ...(input.detail ? { detail: sanitizeFeedText(input.detail, MAX_DETAIL_CHARS) } : {}),
    };

    const list = this.entriesByGroup.get(cleanGroupId) ?? [];
    list.push(entry);
    if (list.length > MAX_ENTRIES_PER_GROUP) {
      list.splice(0, list.length - MAX_ENTRIES_PER_GROUP);
    }
    this.entriesByGroup.set(cleanGroupId, list);
    this.persistAppend(cleanGroupId, entry, list);
    return entry;
  }

  updateEntry(
    groupId: string,
    entryId: string,
    patch: {
      readonly outcome?: QqGroupFeedInboundOutcome;
      readonly triggerReason?: string;
      readonly detail?: string;
    },
  ): QqGroupFeedEntry | null {
    const cleanGroupId = groupId.trim();
    if (!isValidGroupId(cleanGroupId) || !entryId.trim()) return null;
    this.ensureGroupLoaded(cleanGroupId);
    const list = this.entriesByGroup.get(cleanGroupId);
    if (!list) return null;
    const idx = list.findIndex((item) => item.id === entryId);
    if (idx < 0) return null;
    const current = list[idx]!;
    const updated: QqGroupFeedEntry = {
      ...current,
      ...(patch.outcome !== undefined ? { outcome: patch.outcome } : {}),
      ...(patch.triggerReason !== undefined ? { triggerReason: patch.triggerReason } : {}),
      ...(patch.detail !== undefined
        ? { detail: sanitizeFeedText(patch.detail, MAX_DETAIL_CHARS) }
        : {}),
    };
    list[idx] = updated;
    this.persistAppend(cleanGroupId, updated, list);
    return updated;
  }

  listGroups(authorizedGroups: readonly string[]): QqGroupFeedGroupSummary[] {
    const knownIds = new Set<string>();
    const authorizedSet = new Set<string>();
    for (const raw of authorizedGroups) {
      const clean = raw.trim();
      if (isValidGroupId(clean)) {
        knownIds.add(clean);
        authorizedSet.add(clean);
      }
    }
    for (const gid of this.entriesByGroup.keys()) {
      if (isValidGroupId(gid)) knownIds.add(gid);
    }
    if (this.feedDir) {
      const now = Date.now();
      if (this.cachedDiskGroupIds === null || now - this.cachedDiskGroupIdsAtMs > 15_000) {
        const nextDiskIds = new Set<string>();
        if (NodeFS.existsSync(this.feedDir)) {
          try {
            for (const filename of NodeFS.readdirSync(this.feedDir)) {
              if (!filename.endsWith(".jsonl")) continue;
              const gid = filename.slice(0, -".jsonl".length);
              if (isValidGroupId(gid)) nextDiskIds.add(gid);
            }
          } catch {
            // Ignore directory listing errors.
          }
        }
        this.cachedDiskGroupIds = nextDiskIds;
        this.cachedDiskGroupIdsAtMs = now;
      }
      for (const gid of this.cachedDiskGroupIds) {
        knownIds.add(gid);
      }
    }

    const summaries: QqGroupFeedGroupSummary[] = [];
    for (const gid of knownIds) {
      this.ensureGroupLoaded(gid);
      const list = this.entriesByGroup.get(gid) ?? [];
      const latest = list.length > 0 ? list[list.length - 1]! : null;
      let lastReplyAt: number | null = null;
      let repliedCount = 0;
      for (const item of list) {
        if (item.direction === "outbound") {
          repliedCount += 1;
          if (lastReplyAt === null || item.timestamp > lastReplyAt) {
            lastReplyAt = item.timestamp;
          }
        }
      }
      const previewParts = latest
        ? [
            latest.text,
            ...(latest.mediaTags && latest.mediaTags.length > 0 && !latest.text
              ? [latest.mediaTags.map((t) => `[${t}]`).join(" ")]
              : []),
          ].filter(Boolean)
        : [];
      const lastPreview = previewParts.length > 0 ? previewParts.join(" ").slice(0, 90) : null;
      summaries.push({
        groupId: gid,
        ...(this.groupNames.get(gid) ? { groupName: this.groupNames.get(gid) } : {}),
        authorized: authorizedSet.has(gid),
        messageCount: list.length,
        repliedCount,
        lastMessageAt: latest?.timestamp ?? null,
        lastReplyAt,
        lastDirection: latest?.direction ?? null,
        lastSenderName: latest?.senderName ?? null,
        lastPreview,
      });
    }

    return summaries.sort((a, b) => {
      const timeDiff = (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0);
      if (timeDiff !== 0) return timeDiff;
      if (a.authorized !== b.authorized) return a.authorized ? -1 : 1;
      return a.groupId.localeCompare(b.groupId);
    });
  }

  getMessages(groupId: string, options?: QqGroupFeedQueryOptions): QqGroupFeedEntry[] {
    const cleanGroupId = groupId.trim();
    if (!isValidGroupId(cleanGroupId)) return [];
    this.ensureGroupLoaded(cleanGroupId);
    const list = this.entriesByGroup.get(cleanGroupId) ?? [];
    const filter = options?.filter ?? "all";
    const beforeTs = options?.beforeTimestamp;
    const limit = Math.max(1, Math.min(MAX_ENTRIES_PER_GROUP, Math.floor(options?.limit ?? 120)));

    const filtered = list.filter((entry) => {
      if (
        typeof beforeTs === "number" &&
        Number.isFinite(beforeTs) &&
        entry.timestamp >= beforeTs
      ) {
        return false;
      }
      if (filter === "replies") {
        return (
          entry.direction === "outbound" ||
          entry.outcome === "replied" ||
          entry.outcome === "pending" ||
          entry.outcome === "playful_refusal"
        );
      }
      if (filter === "skipped") {
        return (
          entry.direction === "inbound" &&
          entry.outcome !== undefined &&
          entry.outcome !== "replied" &&
          entry.outcome !== "pending"
        );
      }
      return true;
    });

    return filtered.slice(-limit);
  }

  clearGroup(groupId: string): boolean {
    const cleanGroupId = groupId.trim();
    if (!isValidGroupId(cleanGroupId)) return false;
    this.entriesByGroup.set(cleanGroupId, []);
    this.lineCountByGroup.set(cleanGroupId, 0);
    this.loadedGroups.add(cleanGroupId);
    this.dirtyCompactGroups.delete(cleanGroupId);
    this.cachedDiskGroupIds?.delete(cleanGroupId);
    if (this.feedDir) {
      const filePath = NodePath.join(this.feedDir, `${cleanGroupId}.jsonl`);
      try {
        if (NodeFS.existsSync(filePath)) {
          NodeFS.unlinkSync(filePath);
        }
      } catch {
        // Non-fatal delete error.
      }
    }
    return true;
  }

  private ensureGroupLoaded(groupId: string): void {
    if (this.loadedGroups.has(groupId)) return;
    this.loadedGroups.add(groupId);
    if (!this.feedDir) return;
    const filePath = NodePath.join(this.feedDir, `${groupId}.jsonl`);
    if (!NodeFS.existsSync(filePath)) return;
    try {
      const raw = NodeFS.readFileSync(filePath, "utf8");
      const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
      const parsedById = new Map<string, QqGroupFeedEntry>();
      for (const line of lines) {
        try {
          const obj = JSON.parse(line) as Partial<QqGroupFeedEntry>;
          if (
            obj &&
            typeof obj.id === "string" &&
            typeof obj.groupId === "string" &&
            (obj.direction === "inbound" || obj.direction === "outbound") &&
            typeof obj.senderId === "string" &&
            typeof obj.senderName === "string" &&
            typeof obj.text === "string" &&
            typeof obj.timestamp === "number"
          ) {
            parsedById.set(obj.id, obj as QqGroupFeedEntry);
            if (typeof obj.groupName === "string" && obj.groupName.trim()) {
              this.groupNames.set(groupId, obj.groupName.trim());
            }
          }
        } catch {
          // Ignore corrupted trailing line.
        }
      }
      const parsed = Array.from(parsedById.values());
      const trimmed =
        parsed.length > MAX_ENTRIES_PER_GROUP
          ? parsed.slice(parsed.length - MAX_ENTRIES_PER_GROUP)
          : parsed;
      this.entriesByGroup.set(groupId, trimmed);
      this.lineCountByGroup.set(groupId, lines.length);
      if (lines.length > COMPACT_TRIGGER_LINES) {
        this.persistCompact(groupId, trimmed);
      }
    } catch {
      // Non-fatal load error.
    }
  }

  private persistAppend(
    groupId: string,
    entry: QqGroupFeedEntry,
    currentList: readonly QqGroupFeedEntry[],
  ): void {
    if (!this.feedDir) return;
    this.cachedDiskGroupIds?.add(groupId);
    const nextLines = (this.lineCountByGroup.get(groupId) ?? 0) + 1;
    try {
      NodeFS.mkdirSync(this.feedDir, { recursive: true });
      NodeFS.appendFileSync(
        NodePath.join(this.feedDir, `${groupId}.jsonl`),
        `${JSON.stringify(entry)}\n`,
        "utf8",
      );
      this.lineCountByGroup.set(groupId, nextLines);
    } catch {
      // Non-fatal disk write error.
    }
    if (nextLines >= COMPACT_TRIGGER_LINES) {
      this.persistCompact(groupId, currentList);
    }
  }

  private scheduleCompactFlush(): void {
    if (this.compactFlushTimer !== null) return;
    this.compactFlushTimer = setTimeout(() => {
      this.compactFlushTimer = null;
      this.flushPendingCompactions();
    }, 250);
    this.compactFlushTimer.unref?.();
  }

  private persistCompact(groupId: string, _list: readonly QqGroupFeedEntry[]): void {
    if (!this.feedDir) return;
    this.cachedDiskGroupIds?.add(groupId);
    this.dirtyCompactGroups.add(groupId);
    this.scheduleCompactFlush();
  }

  private persistCompactNow(groupId: string, list: readonly QqGroupFeedEntry[]): void {
    if (!this.feedDir) return;
    try {
      NodeFS.mkdirSync(this.feedDir, { recursive: true });
      const payload = list.map((item) => JSON.stringify(item)).join("\n");
      writeFileAtomicSync(
        NodePath.join(this.feedDir, `${groupId}.jsonl`),
        payload.length > 0 ? `${payload}\n` : "",
      );
      this.lineCountByGroup.set(groupId, list.length);
    } catch {
      // Non-fatal disk write error.
    }
  }
}
