import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { QqGroupAnnouncementEntry, QqGroupPolicyConfig } from "@prismux/protocol";

const QQ_GROUP_POLICIES_FILENAME = "qq-group-policies.json";
const MAX_ANNOUNCEMENTS_PER_GROUP = 30;
const MAX_ANNOUNCEMENT_CHARS = 2_000;

interface PersistedPoliciesFile {
  schemaVersion: 1;
  groups: Record<string, QqGroupPolicyConfig>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeGroupId(raw: string): string {
  const clean = raw.trim();
  if (!/^\d{5,15}$/.test(clean)) {
    throw new Error(`Invalid QQ groupId "${raw}". Expected 5-15 numeric digits.`);
  }
  return clean;
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function createDefaultQqGroupPolicy(
  groupId: string,
  groupName?: string,
  now = Date.now(),
): QqGroupPolicyConfig {
  return {
    groupId,
    ...(groupName ? { groupName } : {}),
    chatEnabled: true,
    allowAnnouncements: true,
    allowEssenceReference: true,
    allowReadOnlyProgressQuery: false,
    announcements: [],
    updatedAt: now,
  };
}

/**
 * Persistent store for per-group QQ governance policies and owner-published announcements.
 * Stored under `<dataDir>/data/qq-group-policies.json`.
 */
export class QqGroupPolicyStore {
  readonly filePath: string;
  private groups = new Map<string, QqGroupPolicyConfig>();

  constructor(dataDir: string) {
    this.filePath = join(dataDir, "data", QQ_GROUP_POLICIES_FILENAME);
    this.loadFromDisk();
  }

  listPolicies(): QqGroupPolicyConfig[] {
    return Array.from(this.groups.values())
      .map((item) => this.clonePolicy(item))
      .sort((a, b) => a.groupId.localeCompare(b.groupId));
  }

  getPolicy(groupId: string): QqGroupPolicyConfig {
    const clean = normalizeGroupId(groupId);
    const existing = this.groups.get(clean);
    return existing ? this.clonePolicy(existing) : createDefaultQqGroupPolicy(clean);
  }

  upsertPolicy(
    groupId: string,
    patch: Partial<
      Pick<
        QqGroupPolicyConfig,
        | "groupName"
        | "chatEnabled"
        | "allowAnnouncements"
        | "allowEssenceReference"
        | "allowReadOnlyProgressQuery"
      >
    >,
  ): QqGroupPolicyConfig {
    const clean = normalizeGroupId(groupId);
    const current = this.groups.get(clean) ?? createDefaultQqGroupPolicy(clean);
    const next: QqGroupPolicyConfig = {
      ...current,
      ...(patch.groupName !== undefined
        ? { groupName: patch.groupName.trim().slice(0, 80) || undefined }
        : {}),
      ...(typeof patch.chatEnabled === "boolean" ? { chatEnabled: patch.chatEnabled } : {}),
      ...(typeof patch.allowAnnouncements === "boolean"
        ? { allowAnnouncements: patch.allowAnnouncements }
        : {}),
      ...(typeof patch.allowEssenceReference === "boolean"
        ? { allowEssenceReference: patch.allowEssenceReference }
        : {}),
      ...(typeof patch.allowReadOnlyProgressQuery === "boolean"
        ? { allowReadOnlyProgressQuery: patch.allowReadOnlyProgressQuery }
        : {}),
      updatedAt: Date.now(),
    };
    this.groups.set(clean, next);
    this.persist();
    return this.clonePolicy(next);
  }

  deletePolicy(groupId: string): boolean {
    const clean = normalizeGroupId(groupId);
    const removed = this.groups.delete(clean);
    if (removed) {
      this.persist();
    }
    return removed;
  }

  addAnnouncement(
    groupId: string,
    input: {
      readonly title?: string | undefined;
      readonly content: string;
      readonly createdBy: QqGroupAnnouncementEntry["createdBy"];
      readonly syncedToQqNotice?: boolean | undefined;
      readonly qqNoticeId?: string | undefined;
    },
  ): QqGroupAnnouncementEntry {
    const clean = normalizeGroupId(groupId);
    const content = input.content.trim().slice(0, MAX_ANNOUNCEMENT_CHARS);
    if (content.length === 0) {
      throw new Error("Announcement content must not be empty.");
    }
    const now = Date.now();
    const policy = this.groups.get(clean) ?? createDefaultQqGroupPolicy(clean, undefined, now);
    const entry: QqGroupAnnouncementEntry = {
      id: `ann-${now}-${randomUUID().slice(0, 6)}`,
      groupId: clean,
      title: input.title?.trim().slice(0, 120) || "群公告",
      content,
      createdAt: now,
      updatedAt: now,
      createdBy: input.createdBy,
      ...(input.syncedToQqNotice !== undefined ? { syncedToQqNotice: input.syncedToQqNotice } : {}),
      ...(input.qqNoticeId !== undefined ? { qqNoticeId: input.qqNoticeId } : {}),
    };
    const announcements = [entry, ...policy.announcements].slice(0, MAX_ANNOUNCEMENTS_PER_GROUP);
    this.groups.set(clean, {
      ...policy,
      announcements,
      updatedAt: now,
    });
    this.persist();
    return { ...entry };
  }

  deleteAnnouncement(groupId: string, announcementId: string): boolean {
    const clean = normalizeGroupId(groupId);
    const policy = this.groups.get(clean);
    if (!policy) return false;
    const before = policy.announcements.length;
    const remaining = policy.announcements.filter((item) => item.id !== announcementId);
    if (remaining.length === before) return false;
    this.groups.set(clean, {
      ...policy,
      announcements: remaining,
      updatedAt: Date.now(),
    });
    this.persist();
    return true;
  }

  getSanitizedAnnouncements(groupId: string, limit = 8): string[] {
    const clean = normalizeGroupId(groupId);
    const policy = this.groups.get(clean);
    if (!policy || !policy.allowAnnouncements) {
      return [];
    }
    return policy.announcements.slice(0, limit).map((item) => {
      const title = item.title.replace(/[\r\n]+/g, " ").trim();
      const body = item.content
        .replace(/[\r\n]+/g, " ")
        .trim()
        .slice(0, 320);
      return `[${title}] ${body}`;
    });
  }

  private clonePolicy(policy: QqGroupPolicyConfig): QqGroupPolicyConfig {
    return {
      ...policy,
      announcements: policy.announcements.map((item) => ({ ...item })),
    };
  }

  private loadFromDisk(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf8")) as unknown;
      if (!isRecord(raw) || !isRecord(raw["groups"])) return;
      for (const [gid, value] of Object.entries(raw["groups"])) {
        if (!/^\d{5,15}$/.test(gid) || !isRecord(value)) continue;
        const announcements: QqGroupAnnouncementEntry[] = [];
        if (Array.isArray(value["announcements"])) {
          for (const item of value["announcements"]) {
            if (!isRecord(item) || typeof item["content"] !== "string") continue;
            announcements.push({
              id: typeof item["id"] === "string" ? item["id"] : `ann-${randomUUID().slice(0, 8)}`,
              groupId: gid,
              title: typeof item["title"] === "string" ? item["title"] : "群公告",
              content: item["content"],
              createdAt: typeof item["createdAt"] === "number" ? item["createdAt"] : Date.now(),
              updatedAt: typeof item["updatedAt"] === "number" ? item["updatedAt"] : Date.now(),
              createdBy:
                item["createdBy"] === "owner_desktop" ||
                item["createdBy"] === "owner_qq" ||
                item["createdBy"] === "chief_secretary" ||
                item["createdBy"] === "qq_notice_sync"
                  ? item["createdBy"]
                  : "owner_desktop",
              ...(typeof item["syncedToQqNotice"] === "boolean"
                ? { syncedToQqNotice: item["syncedToQqNotice"] }
                : {}),
              ...(typeof item["qqNoticeId"] === "string" ? { qqNoticeId: item["qqNoticeId"] } : {}),
            });
          }
        }
        this.groups.set(gid, {
          groupId: gid,
          ...(typeof value["groupName"] === "string" ? { groupName: value["groupName"] } : {}),
          chatEnabled: value["chatEnabled"] !== false,
          allowAnnouncements: value["allowAnnouncements"] !== false,
          allowEssenceReference: value["allowEssenceReference"] !== false,
          allowReadOnlyProgressQuery: value["allowReadOnlyProgressQuery"] === true,
          announcements,
          updatedAt: typeof value["updatedAt"] === "number" ? value["updatedAt"] : Date.now(),
        });
      }
    } catch {
      // ignore corrupted file and start cleanly
    }
  }

  private persist(): void {
    const payload: PersistedPoliciesFile = {
      schemaVersion: 1,
      groups: Object.fromEntries(this.groups.entries()),
    };
    writeJsonAtomic(this.filePath, payload);
  }
}
