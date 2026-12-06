import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { writeFileAtomicSync } from "./version.js";

export const STICKER_EMOTIONS = [
  "happy",
  "laugh",
  "cute",
  "shy",
  "speechless",
  "shocked",
  "sad",
  "angry",
  "confused",
  "tired",
  "agree",
  "greeting",
] as const;

export type StickerEmotion = (typeof STICKER_EMOTIONS)[number];

export type StickerScope = "global" | "private_only" | `group:${string}`;

export interface StickerEntry {
  id: string;
  sha256: string;
  fileName: string;
  relativePath: string;
  mimeType: string;
  sizeBytes: number;
  emotion: StickerEmotion;
  scenes: string[];
  caption: string;
  character: string;
  scope: StickerScope;
  weight: number;
  enabled: boolean;
  source: "upload" | "clipboard" | "folder" | "qq_favorite";
  remoteUrl?: string;
  createdAt: number;
  updatedAt: number;
}

export interface StickerUploadInput {
  base64Data: string;
  fileName?: string;
  mimeType?: string;
  emotion?: StickerEmotion;
  scenes?: string[];
  caption?: string;
  character?: string;
  scope?: StickerScope;
  weight?: number;
  source?: "upload" | "clipboard";
}

export interface StickerTagPatch {
  emotion?: StickerEmotion;
  scenes?: string[];
  caption?: string;
  character?: string;
  scope?: StickerScope;
  weight?: number;
  enabled?: boolean;
}

const MAX_STICKER_BYTES = 2 * 1024 * 1024;
const ALLOWED_EXT_TO_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};
const MIME_TO_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
};

const FOLDER_EMOTION_ALIAS: Record<string, StickerEmotion> = {
  happy: "happy",
  开心: "happy",
  高兴: "happy",
  laugh: "laugh",
  大笑: "laugh",
  笑死: "laugh",
  cute: "cute",
  卖萌: "cute",
  可爱: "cute",
  贴贴: "cute",
  shy: "shy",
  害羞: "shy",
  speechless: "speechless",
  无语: "speechless",
  流汗: "speechless",
  shocked: "shocked",
  震惊: "shocked",
  sad: "sad",
  委屈: "sad",
  难过: "sad",
  angry: "angry",
  生气: "angry",
  confused: "confused",
  疑惑: "confused",
  问号: "confused",
  tired: "tired",
  困: "tired",
  摸鱼: "tired",
  agree: "agree",
  赞同: "agree",
  点赞: "agree",
  greeting: "greeting",
  打招呼: "greeting",
  早安: "greeting",
  晚安: "greeting",
};

/**
 * Sanitizes sticker metadata fields so they can never inject prompt newlines,
 * hidden zero-width control characters, or oversized instructions into LLM prompts.
 */
export function sanitizeStickerText(raw: string | undefined, maxLength = 160): string {
  if (!raw) return "";
  return raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\u200B-\u200F\u202A-\u202E\uFEFF]/g, "")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, maxLength);
}

export function normalizeStickerEmotion(raw: unknown): StickerEmotion {
  if (typeof raw === "string") {
    const key = raw.trim().toLowerCase();
    if ((STICKER_EMOTIONS as readonly string[]).includes(key)) {
      return key as StickerEmotion;
    }
    const mapped = FOLDER_EMOTION_ALIAS[raw.trim()] ?? FOLDER_EMOTION_ALIAS[key];
    if (mapped) return mapped;
  }
  return "cute";
}

export function normalizeStickerScope(raw: unknown): StickerScope {
  if (raw === "global" || raw === "private_only") {
    return raw;
  }
  if (typeof raw === "string" && raw.startsWith("group:")) {
    const gid = raw.slice("group:".length).trim();
    if (/^\d{4,16}$/.test(gid)) {
      return `group:${gid}`;
    }
  }
  return "global";
}

function normalizeScenes(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const deduped = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const clean = sanitizeStickerText(item, 32);
    if (clean.length > 0) {
      deduped.add(clean);
    }
    if (deduped.size >= 8) break;
  }
  return Array.from(deduped);
}

function detectImageExtFromMagic(buf: Buffer): string | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return ".png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return ".jpg";
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return ".gif";
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return ".webp";
  }
  return null;
}

/**
 * Local visual sticker library with structured emotion/scene/caption tags, SHA-256 deduplication,
 * 4 import methods (upload, clipboard paste, folder scan, QQ favorites sync), and strict scope isolation.
 */
export class StickerLibraryStore {
  private readonly rootDir: string;
  private readonly assetsDir: string;
  private readonly indexPath: string;
  private entries: StickerEntry[] = [];

  constructor(pluginDataDir: string) {
    this.rootDir = resolve(pluginDataDir, "stickers");
    this.assetsDir = join(this.rootDir, "assets");
    this.indexPath = join(this.rootDir, "stickers.json");
    this.load();
  }

  getRootDir(): string {
    return this.rootDir;
  }

  getAssetsDir(): string {
    return this.assetsDir;
  }

  getAbsoluteAssetPath(entry: StickerEntry): string | null {
    if (!entry.relativePath) return null;
    const candidate = resolve(this.rootDir, entry.relativePath);
    if (!candidate.startsWith(this.rootDir)) return null;
    return candidate;
  }

  list(filter?: {
    emotion?: StickerEmotion;
    scope?: StickerScope;
    search?: string;
  }): StickerEntry[] {
    let result = [...this.entries];
    if (filter?.emotion) {
      result = result.filter((e) => e.emotion === filter.emotion);
    }
    if (filter?.scope) {
      result = result.filter((e) => e.scope === filter.scope);
    }
    if (filter?.search && filter.search.trim().length > 0) {
      const q = filter.search.trim().toLowerCase();
      result = result.filter(
        (e) =>
          e.id.toLowerCase().includes(q) ||
          e.caption.toLowerCase().includes(q) ||
          e.character.toLowerCase().includes(q) ||
          e.emotion.toLowerCase().includes(q) ||
          e.scenes.some((s) => s.toLowerCase().includes(q)),
      );
    }
    return result;
  }

  getById(id: string): StickerEntry | undefined {
    return this.entries.find((e) => e.id === id);
  }

  /**
   * Returns stickers physically visible to the target scope:
   * - `owner_chief` sees `global` + `private_only`
   * - `qq_group:<gid>` sees ONLY `global` + `group:<gid>` (NEVER `private_only` or other groups!)
   */
  selectForCallerScope(
    callerScope: "owner_chief" | `qq_group:${string}`,
    limit = 24,
  ): StickerEntry[] {
    const allowed = this.entries.filter((e) => {
      if (!e.enabled) return false;
      if (e.scope === "global") return true;
      if (callerScope === "owner_chief") {
        return e.scope === "private_only";
      }
      const groupId = callerScope.slice("qq_group:".length);
      return e.scope === `group:${groupId}`;
    });
    return allowed
      .sort((a, b) => b.weight - a.weight || b.updatedAt - a.updatedAt)
      .slice(0, Math.max(1, Math.min(60, limit)));
  }

  buildPromptCatalog(callerScope: "owner_chief" | `qq_group:${string}`, limit = 20): string {
    const items = this.selectForCallerScope(callerScope, limit);
    if (items.length === 0) return "";
    return items
      .map((s) => {
        const scenes = s.scenes.length > 0 ? s.scenes.join("/") : "通用";
        const desc = s.caption || s.character || s.emotion;
        return `- [STICKER:${s.id}] emotion=${s.emotion} scenes=${scenes} desc=${desc}`;
      })
      .join("\n");
  }

  uploadBase64(
    input: StickerUploadInput,
  ): { ok: true; entry: StickerEntry; deduplicated: boolean } | { ok: false; error: string } {
    const rawB64 = input.base64Data.trim().replace(/^data:[^;]+;base64,/, "");
    if (!rawB64) {
      return { ok: false, error: "图片数据为空" };
    }
    const buffer = Buffer.from(rawB64, "base64");
    if (buffer.length === 0) {
      return { ok: false, error: "无效的 Base64 图片内容" };
    }
    if (buffer.length > MAX_STICKER_BYTES) {
      return {
        ok: false,
        error: `表情包体积超过 2 MiB 上限（当前 ${(buffer.length / (1024 * 1024)).toFixed(2)} MiB）`,
      };
    }

    const magicExt = detectImageExtFromMagic(buffer);
    const hintExt =
      (input.mimeType ? MIME_TO_EXT[input.mimeType.toLowerCase()] : undefined) ??
      (input.fileName ? extname(input.fileName).toLowerCase() : undefined);
    const ext = magicExt ?? (hintExt && ALLOWED_EXT_TO_MIME[hintExt] ? hintExt : null);
    if (!ext || !ALLOWED_EXT_TO_MIME[ext]) {
      return { ok: false, error: "仅支持 PNG / JPG / GIF / WebP 表情包图片" };
    }

    const sha256 = createHash("sha256").update(buffer).digest("hex");
    const existing = this.entries.find((e) => e.sha256 === sha256);
    if (existing) {
      return { ok: true, entry: existing, deduplicated: true };
    }

    mkdirSync(this.assetsDir, { recursive: true });
    const id = `stk_${sha256.slice(0, 12)}`;
    const fileName = `${id}${ext}`;
    const absPath = join(this.assetsDir, fileName);
    writeFileSync(absPath, buffer);

    const now = Date.now();
    const defaultCaption = input.fileName
      ? sanitizeStickerText(basename(input.fileName, extname(input.fileName)), 160)
      : "";
    const entry: StickerEntry = {
      id,
      sha256,
      fileName,
      relativePath: `assets/${fileName}`,
      mimeType: ALLOWED_EXT_TO_MIME[ext]!,
      sizeBytes: buffer.length,
      emotion: normalizeStickerEmotion(input.emotion),
      scenes: normalizeScenes(input.scenes),
      caption: sanitizeStickerText(input.caption ?? defaultCaption, 160),
      character: sanitizeStickerText(input.character, 40),
      scope: normalizeStickerScope(input.scope),
      weight:
        typeof input.weight === "number" && Number.isFinite(input.weight)
          ? Math.max(1, Math.min(10, Math.round(input.weight)))
          : 5,
      enabled: true,
      source: input.source ?? "upload",
      createdAt: now,
      updatedAt: now,
    };
    this.entries.unshift(entry);
    this.save();
    return { ok: true, entry, deduplicated: false };
  }

  /**
   * Scans a local directory recursively (max depth 2) for PNG/JPG/GIF/WebP stickers.
   * Automatically infers `emotion` from subfolder names (e.g. `开心/` -> `happy`, `无语/` -> `speechless`).
   */
  scanLocalFolder(
    folderPath: string,
    defaults?: { scope?: StickerScope; character?: string; maxImport?: number },
  ): { ok: boolean; imported: number; deduplicated: number; skipped: number; error?: string } {
    const absRoot = resolve(folderPath.trim());
    if (!existsSync(absRoot)) {
      return {
        ok: false,
        imported: 0,
        deduplicated: 0,
        skipped: 0,
        error: `目录不存在：${absRoot}`,
      };
    }
    const rootStat = statSync(absRoot);
    if (!rootStat.isDirectory()) {
      return { ok: false, imported: 0, deduplicated: 0, skipped: 0, error: "指定路径不是目录" };
    }

    const maxImport = Math.max(1, Math.min(200, defaults?.maxImport ?? 100));
    let imported = 0;
    let deduplicated = 0;
    let skipped = 0;

    const walk = (dir: string, depth: number, inheritedEmotion?: StickerEmotion): void => {
      if (depth > 2 || imported + deduplicated >= maxImport) return;
      for (const dirent of readdirSync(dir, { withFileTypes: true })) {
        if (imported + deduplicated >= maxImport) break;
        const full = join(dir, dirent.name);
        if (dirent.isDirectory()) {
          const folderEmotion =
            FOLDER_EMOTION_ALIAS[dirent.name] ??
            FOLDER_EMOTION_ALIAS[dirent.name.toLowerCase()] ??
            inheritedEmotion;
          walk(full, depth + 1, folderEmotion);
          continue;
        }
        if (!dirent.isFile()) continue;
        const ext = extname(dirent.name).toLowerCase();
        if (!ALLOWED_EXT_TO_MIME[ext]) {
          skipped += 1;
          continue;
        }
        try {
          const buf = readFileSync(full);
          if (buf.length === 0 || buf.length > MAX_STICKER_BYTES) {
            skipped += 1;
            continue;
          }
          const res = this.uploadBase64({
            base64Data: buf.toString("base64"),
            fileName: dirent.name,
            emotion: inheritedEmotion ?? "cute",
            caption: basename(dirent.name, ext),
            character: defaults?.character,
            scope: defaults?.scope ?? "global",
            source: "upload",
          });
          if (res.ok) {
            if (res.deduplicated) {
              deduplicated += 1;
            } else {
              res.entry.source = "folder";
              imported += 1;
            }
          } else {
            skipped += 1;
          }
        } catch {
          skipped += 1;
        }
      }
    };

    walk(absRoot, 0, undefined);
    this.save();
    return { ok: true, imported, deduplicated, skipped };
  }

  /**
   * Imports read-only QQ favorite sticker URLs returned by `fetch_custom_face` (deduplicated by URL hash).
   */
  importQqFavoriteUrls(
    urls: readonly string[],
    defaults?: { scope?: StickerScope },
  ): { imported: number; deduplicated: number } {
    let imported = 0;
    let deduplicated = 0;
    const now = Date.now();
    for (const rawUrl of urls) {
      const url = rawUrl.trim();
      if (!/^https?:\/\//i.test(url)) continue;
      const sha256 = createHash("sha256").update(url).digest("hex");
      if (this.entries.some((e) => e.sha256 === sha256 || e.remoteUrl === url)) {
        deduplicated += 1;
        continue;
      }
      const id = `qqfav_${sha256.slice(0, 12)}`;
      this.entries.unshift({
        id,
        sha256,
        fileName: `${id}.webp`,
        relativePath: "",
        mimeType: "image/webp",
        sizeBytes: 0,
        emotion: "cute",
        scenes: ["QQ收藏"],
        caption: "QQ 收藏表情（待补充标签）",
        character: "",
        scope: normalizeStickerScope(defaults?.scope ?? "global"),
        weight: 4,
        enabled: true,
        source: "qq_favorite",
        remoteUrl: url,
        createdAt: now,
        updatedAt: now,
      });
      imported += 1;
    }
    if (imported > 0) {
      this.save();
    }
    return { imported, deduplicated };
  }

  updateTags(id: string, patch: StickerTagPatch): StickerEntry | null {
    const entry = this.entries.find((e) => e.id === id);
    if (!entry) return null;
    if (patch.emotion !== undefined) {
      entry.emotion = normalizeStickerEmotion(patch.emotion);
    }
    if (patch.scenes !== undefined) {
      entry.scenes = normalizeScenes(patch.scenes);
    }
    if (patch.caption !== undefined) {
      entry.caption = sanitizeStickerText(patch.caption, 160);
    }
    if (patch.character !== undefined) {
      entry.character = sanitizeStickerText(patch.character, 40);
    }
    if (patch.scope !== undefined) {
      entry.scope = normalizeStickerScope(patch.scope);
    }
    if (patch.weight !== undefined && Number.isFinite(patch.weight)) {
      entry.weight = Math.max(1, Math.min(10, Math.round(patch.weight)));
    }
    if (patch.enabled !== undefined) {
      entry.enabled = Boolean(patch.enabled);
    }
    entry.updatedAt = Date.now();
    this.save();
    return { ...entry };
  }

  batchUpdateTags(ids: readonly string[], patch: StickerTagPatch): number {
    const idSet = new Set(ids);
    let updated = 0;
    for (const entry of this.entries) {
      if (!idSet.has(entry.id)) continue;
      if (patch.emotion !== undefined) entry.emotion = normalizeStickerEmotion(patch.emotion);
      if (patch.scenes !== undefined) entry.scenes = normalizeScenes(patch.scenes);
      if (patch.caption !== undefined) entry.caption = sanitizeStickerText(patch.caption, 160);
      if (patch.character !== undefined) entry.character = sanitizeStickerText(patch.character, 40);
      if (patch.scope !== undefined) entry.scope = normalizeStickerScope(patch.scope);
      if (patch.weight !== undefined && Number.isFinite(patch.weight)) {
        entry.weight = Math.max(1, Math.min(10, Math.round(patch.weight)));
      }
      if (patch.enabled !== undefined) entry.enabled = Boolean(patch.enabled);
      entry.updatedAt = Date.now();
      updated += 1;
    }
    if (updated > 0) {
      this.save();
    }
    return updated;
  }

  delete(id: string): boolean {
    const idx = this.entries.findIndex((e) => e.id === id);
    if (idx < 0) return false;
    const [removed] = this.entries.splice(idx, 1);
    if (removed && removed.relativePath) {
      const abs = this.getAbsoluteAssetPath(removed);
      if (abs && existsSync(abs)) {
        try {
          unlinkSync(abs);
        } catch {
          // Best-effort asset cleanup.
        }
      }
    }
    this.save();
    return true;
  }

  private load(): void {
    if (!existsSync(this.indexPath)) {
      this.entries = [];
      return;
    }
    try {
      const raw = JSON.parse(readFileSync(this.indexPath, "utf8")) as unknown;
      if (Array.isArray(raw)) {
        this.entries = raw.filter(
          (item): item is StickerEntry =>
            typeof item === "object" &&
            item !== null &&
            typeof (item as StickerEntry).id === "string",
        );
      }
    } catch {
      this.entries = [];
    }
  }

  private save(): void {
    mkdirSync(this.rootDir, { recursive: true });
    writeFileAtomicSync(this.indexPath, JSON.stringify(this.entries, null, 2));
  }
}
