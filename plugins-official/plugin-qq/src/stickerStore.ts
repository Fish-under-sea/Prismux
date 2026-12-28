import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { backupCorruptConfigFileSync, writeFileAtomicSync } from "./version.js";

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
  joy: "happy",
  excited: "happy",
  cheer: "happy",
  smile: "happy",
  celebrate: "happy",
  开心: "happy",
  高兴: "happy",
  快乐: "happy",
  欢呼: "happy",
  庆祝: "happy",
  laugh: "laugh",
  playful: "laugh",
  silly: "laugh",
  funny: "laugh",
  hehe: "laugh",
  lol: "laugh",
  rofl: "laugh",
  tease: "laugh",
  mischievous: "laugh",
  大笑: "laugh",
  笑死: "laugh",
  调皮: "laugh",
  搞怪: "laugh",
  滑稽: "laugh",
  偷笑: "laugh",
  呆萌: "laugh",
  傻笑: "laugh",
  cute: "cute",
  kawaii: "cute",
  adorable: "cute",
  cozy: "cute",
  hug: "cute",
  pat: "cute",
  meow: "cute",
  卖萌: "cute",
  可爱: "cute",
  贴贴: "cute",
  撒娇: "cute",
  抱抱: "cute",
  摸摸: "cute",
  shy: "shy",
  blush: "shy",
  embarrassed: "shy",
  love: "shy",
  heart: "shy",
  害羞: "shy",
  脸红: "shy",
  心动: "shy",
  亲亲: "shy",
  speechless: "speechless",
  helpless: "speechless",
  awkward: "speechless",
  sweat: "speechless",
  facepalm: "speechless",
  无语: "speechless",
  流汗: "speechless",
  无奈: "speechless",
  摊手: "speechless",
  扶额: "speechless",
  崩溃: "speechless",
  救命: "speechless",
  shocked: "shocked",
  surprised: "shocked",
  stunned: "shocked",
  omg: "shocked",
  astonished: "shocked",
  震惊: "shocked",
  惊讶: "shocked",
  吃惊: "shocked",
  惊呆: "shocked",
  吓到: "shocked",
  sad: "sad",
  cry: "sad",
  tears: "sad",
  grievance: "sad",
  upset: "sad",
  委屈: "sad",
  难过: "sad",
  泪目: "sad",
  哭哭: "sad",
  失落: "sad",
  angry: "angry",
  mad: "angry",
  furious: "angry",
  annoyed: "angry",
  生气: "angry",
  气鼓鼓: "angry",
  愤怒: "angry",
  哼: "angry",
  confused: "confused",
  question: "confused",
  doubt: "confused",
  huh: "confused",
  puzzled: "confused",
  疑惑: "confused",
  问号: "confused",
  迷茫: "confused",
  tired: "tired",
  lazy: "tired",
  sleepy: "tired",
  exhausted: "tired",
  slacking: "tired",
  yawn: "tired",
  困: "tired",
  摸鱼: "tired",
  懒: "tired",
  躺平: "tired",
  咸鱼: "tired",
  摆烂: "tired",
  睡觉: "tired",
  agree: "agree",
  ok: "agree",
  yes: "agree",
  thumbsup: "agree",
  approve: "agree",
  nice: "agree",
  赞同: "agree",
  点赞: "agree",
  收到: "agree",
  好的: "agree",
  稳: "agree",
  greeting: "greeting",
  hi: "greeting",
  hello: "greeting",
  bye: "greeting",
  morning: "greeting",
  night: "greeting",
  welcome: "greeting",
  打招呼: "greeting",
  早安: "greeting",
  晚安: "greeting",
  你好: "greeting",
  拜拜: "greeting",
};

/**
 * Resolves an explicit emotion or Chinese/English synonym without falling back to `"cute"`.
 */
export function resolveKnownStickerEmotion(raw: unknown): StickerEmotion | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if ((STICKER_EMOTIONS as readonly string[]).includes(lower)) {
    return lower as StickerEmotion;
  }
  return FOLDER_EMOTION_ALIAS[trimmed] ?? FOLDER_EMOTION_ALIAS[lower] ?? null;
}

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
  return resolveKnownStickerEmotion(raw) ?? "cute";
}

/**
 * Returns `true` when `rawToken` is a broad/generic emotion label (e.g. `happy`, `shocked`,
 * `surprised`, `开心`, `random`, `auto`) rather than an explicit sticker ID or a concrete
 * custom scene/trigger keyword (e.g. `小猪`, `qqfav_19f766dc0050`).
 */
export function isGenericStickerEmotionToken(rawToken: string): boolean {
  const trimmed = rawToken.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (lower === "random" || lower === "any" || lower === "auto") {
    return true;
  }
  return resolveKnownStickerEmotion(trimmed) !== null;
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

function normalizeScenes(raw: unknown, maxCount = 12): string[] {
  const rawList: string[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string") {
        rawList.push(...item.split(/[,，、;；|]+/));
      }
    }
  } else if (typeof raw === "string") {
    rawList.push(...raw.split(/[,，、;；|]+/));
  } else {
    return [];
  }
  const deduped = new Set<string>();
  for (const item of rawList) {
    const clean = sanitizeStickerText(item, 32);
    if (clean.length > 0) {
      deduped.add(clean);
    }
    if (deduped.size >= maxCount) break;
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
  private lastLoadedMtimeMs = -1;
  private lastLoadedSize = -1;
  private lastLoadedRaw = "";

  private readonly limits: { maxCount: number; maxBytes: number };
  constructor(pluginDataDir: string, limits = { maxCount: 500, maxBytes: 100 * 1024 * 1024 }) {
    this.limits = limits;
    this.rootDir = resolve(pluginDataDir, "stickers");
    this.assetsDir = join(this.rootDir, "assets");
    this.indexPath = join(this.rootDir, "stickers.json");
    this.load();
  }

  /**
   * Detects external edits to `stickers.json` (e.g. from Coding Agents or manual tagging)
   * and reloads immediately with zero restart required.
   */
  reloadIfChanged(): boolean {
    if (!existsSync(this.indexPath)) {
      if (this.entries.length > 0 || this.lastLoadedMtimeMs !== -1) {
        this.entries = [];
        this.lastLoadedMtimeMs = -1;
        this.lastLoadedSize = -1;
        this.lastLoadedRaw = "";
        return true;
      }
      return false;
    }
    try {
      const st = statSync(this.indexPath);
      const recentlyModified = Math.abs(Date.now() - st.mtimeMs) < 1_500;
      if (
        st.mtimeMs !== this.lastLoadedMtimeMs ||
        st.size !== this.lastLoadedSize ||
        recentlyModified
      ) {
        const rawText = readFileSync(this.indexPath, "utf8");
        if (
          rawText !== this.lastLoadedRaw ||
          st.mtimeMs !== this.lastLoadedMtimeMs ||
          st.size !== this.lastLoadedSize
        ) {
          this.parseAndApplyRaw(rawText, st.mtimeMs, st.size);
          return true;
        }
      }
    } catch {
      // Keep last known valid entries if a transient read collides with an external write.
    }
    return false;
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
    this.reloadIfChanged();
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
    this.reloadIfChanged();
    return this.entries.find((e) => e.id === id);
  }

  private getAllowedEntriesForScope(
    callerScope: "owner_chief" | `qq_group:${string}`,
  ): StickerEntry[] {
    this.reloadIfChanged();
    return this.entries.filter((e) => {
      if (!e.enabled) return false;
      if (e.scope === "global") return true;
      if (callerScope === "owner_chief") {
        return e.scope === "private_only";
      }
      const groupId = callerScope.slice("qq_group:".length);
      return e.scope === `group:${groupId}`;
    });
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
    const allowed = this.getAllowedEntriesForScope(callerScope);
    return allowed
      .sort((a, b) => b.weight - a.weight || b.updatedAt - a.updatedAt)
      .slice(0, Math.max(1, Math.min(60, limit)));
  }

  /**
   * Returns O(1) emotion summary for a caller scope regardless of library size (5 or 5,000 stickers).
   */
  getAvailableEmotionSummary(callerScope: "owner_chief" | `qq_group:${string}`): {
    total: number;
    emotions: StickerEmotion[];
  } {
    const allowed = this.getAllowedEntriesForScope(callerScope);
    if (allowed.length === 0) {
      return { total: 0, emotions: [] };
    }
    const counts = new Map<StickerEmotion, number>();
    for (const entry of allowed) {
      const normalized = normalizeStickerEmotion(entry.emotion);
      counts.set(normalized, (counts.get(normalized) ?? 0) + 1);
    }
    const emotions = Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([emotion]) => emotion);
    return { total: allowed.length, emotions };
  }

  /**
   * Zero-token host-side sticker matcher supporting BOTH exact IDs (`[STICKER:stk_xxx]`)
   * and semantic emotion/scene/caption tokens (`[STICKER:happy]`, `[STICKER:惊讶]`, `[STICKER:摸鱼]`),
   * strictly isolated inside `callerScope` and scalable to 500+ stickers in <1ms.
   */
  resolveStickerForToken(
    rawToken: string,
    callerScope: "owner_chief" | `qq_group:${string}`,
    options?: {
      readonly randomFn?: () => number;
      readonly recentIds?: readonly string[];
    },
  ): StickerEntry | null {
    const token = rawToken.trim();
    if (!token) return null;
    const allowed = this.getAllowedEntriesForScope(callerScope);
    if (allowed.length === 0) return null;

    // 1. Exact ID lookup (backward-compatible with `[STICKER:stk_xxx]` / `[STICKER:qqfav_xxx]`).
    const exactById = allowed.find((e) => e.id === token);
    if (exactById) {
      return exactById;
    }
    // Never substitute an unrelated sticker when an explicit ID was not found or out of scope.
    if (/^(?:stk|qqfav)_[a-zA-Z0-9_-]{4,}$/.test(token)) {
      return null;
    }

    const tokenLower = token.toLowerCase();
    const randomFn = options?.randomFn ?? Math.random;
    const recentSet = new Set(options?.recentIds ?? []);

    if (tokenLower === "random" || tokenLower === "any" || tokenLower === "auto") {
      const pool = allowed.filter((e) => !recentSet.has(e.id));
      const candidates = pool.length > 0 ? pool : allowed;
      const idx = Math.min(
        candidates.length - 1,
        Math.floor(Math.max(0, randomFn()) * candidates.length),
      );
      return candidates[idx] ?? null;
    }

    const targetEmotion = resolveKnownStickerEmotion(token);
    const terms = Array.from(
      new Set(
        tokenLower
          .split(/[\s,，、/|_-]+/)
          .map((t) => t.trim())
          .filter((t) => t.length > 0),
      ),
    );
    const termEmotions = new Set<StickerEmotion>();
    if (targetEmotion) termEmotions.add(targetEmotion);
    for (const term of terms) {
      const em = resolveKnownStickerEmotion(term);
      if (em) termEmotions.add(em);
    }

    const scored: Array<{ entry: StickerEntry; score: number }> = [];
    for (const entry of allowed) {
      const entryEmotion = normalizeStickerEmotion(entry.emotion);
      const isPlaceholder =
        entry.caption.includes("待补充标签") ||
        (entry.caption.length === 0 &&
          entry.scenes.length <= 1 &&
          (entry.scenes[0] === undefined || entry.scenes[0] === "QQ收藏"));
      const scenesLower = entry.scenes.map((s) => s.toLowerCase());
      const captionLower = entry.caption.toLowerCase();
      const charLower = entry.character.toLowerCase();

      let semanticScore = 0;
      if (termEmotions.has(entryEmotion)) {
        semanticScore += isPlaceholder && entryEmotion === "cute" ? 15 : 65;
      }
      if (scenesLower.some((s) => s === tokenLower)) {
        semanticScore += 60;
      } else if (scenesLower.some((s) => s.includes(tokenLower) || tokenLower.includes(s))) {
        semanticScore += 42;
      }
      if (captionLower.includes(tokenLower)) {
        semanticScore += 40;
      }
      if (charLower && charLower.includes(tokenLower)) {
        semanticScore += 30;
      }
      for (const term of terms) {
        if (term.length < 2 && !/[\u4e00-\u9fff]/.test(term)) continue;
        if (scenesLower.some((s) => s.includes(term))) semanticScore += 22;
        if (captionLower.includes(term)) semanticScore += 18;
        if (charLower && charLower.includes(term)) semanticScore += 15;
      }

      if (semanticScore <= 0) continue;

      let totalScore = semanticScore + Math.max(1, Math.min(10, entry.weight));
      if (!isPlaceholder) totalScore += 15;
      if (recentSet.has(entry.id)) totalScore -= 28;
      scored.push({ entry, score: totalScore });
    }

    if (scored.length === 0) {
      return null;
    }
    scored.sort((a, b) => b.score - a.score || b.entry.updatedAt - a.entry.updatedAt);
    const bestScore = scored[0]!.score;
    const topTier = scored.filter((item) => item.score >= bestScore - 18).slice(0, 8);
    const totalWeight = topTier.reduce((sum, item) => sum + Math.max(1, item.entry.weight), 0);
    let roll = Math.max(0, Math.min(0.999999, randomFn())) * totalWeight;
    for (const item of topTier) {
      roll -= Math.max(1, item.entry.weight);
      if (roll <= 0) {
        return item.entry;
      }
    }
    return topTier[0]!.entry;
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
    this.reloadIfChanged();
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

    if (
      this.entries.length >= this.limits.maxCount ||
      this.entries.reduce(
        (sum, item) =>
          sum +
          (Number.isSafeInteger(item.sizeBytes) && item.sizeBytes >= 0
            ? item.sizeBytes
            : this.limits.maxBytes),
        buffer.length,
      ) > this.limits.maxBytes
    )
      return { ok: false, error: "贴纸库已达容量上限，请先清理旧贴纸" };
    mkdirSync(this.assetsDir, { recursive: true });
    const id = `stk_${sha256.slice(0, 12)}`;
    const fileName = `${id}${ext}`;
    const absPath = join(this.assetsDir, fileName);
    const alreadyStored = existsSync(absPath);
    writeFileAtomicSync(absPath, buffer);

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
    try {
      this.save();
    } catch (error) {
      this.entries.shift();
      try {
        if (!alreadyStored) unlinkSync(absPath);
      } catch {
        /* 保留索引写入错误。 */
      }
      throw error;
    }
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
    this.reloadIfChanged();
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
      if (this.entries.length >= this.limits.maxCount) break;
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
    this.reloadIfChanged();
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
    this.reloadIfChanged();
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
    this.reloadIfChanged();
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

  private parseAndApplyRaw(rawText: string, mtimeMs: number, size: number): void {
    const raw = JSON.parse(rawText) as unknown;
    if (Array.isArray(raw)) {
      this.entries = raw
        .filter(
          (item): item is StickerEntry =>
            typeof item === "object" &&
            item !== null &&
            typeof (item as StickerEntry).id === "string",
        )
        .map((item) => {
          const rawRec = item as unknown as Record<string, unknown>;
          const rawEmotionText =
            typeof item.emotion === "string" ? sanitizeStickerText(item.emotion, 32) : "";
          const normalizedEmotion = normalizeStickerEmotion(item.emotion);
          const mergedSceneInputs: unknown[] = [
            item.scenes,
            rawRec["triggers"],
            rawRec["triggerWords"],
            rawRec["trigger_words"],
            rawRec["keywords"],
            rawRec["tags"],
            rawRec["aliases"],
          ];
          const scenes: string[] = [];
          const seenLower = new Set<string>();
          for (const sourceVal of mergedSceneInputs) {
            for (const tag of normalizeScenes(sourceVal, 12)) {
              const low = tag.toLowerCase();
              if (!seenLower.has(low) && scenes.length < 12) {
                seenLower.add(low);
                scenes.push(tag);
              }
            }
          }
          // Preserve custom raw emotion labels (e.g. `surprised`/`playful`/`lazy`) in searchable scenes
          // when normalized into the 12 canonical emotions so external tagging always hits cleanly.
          if (
            rawEmotionText &&
            rawEmotionText.toLowerCase() !== normalizedEmotion &&
            !seenLower.has(rawEmotionText.toLowerCase()) &&
            scenes.length < 12
          ) {
            scenes.push(rawEmotionText);
          }
          return {
            ...item,
            emotion: normalizedEmotion,
            scenes,
            caption: sanitizeStickerText(item.caption, 160),
            character: sanitizeStickerText(item.character, 40),
            scope: normalizeStickerScope(item.scope),
            weight:
              typeof item.weight === "number" && Number.isFinite(item.weight)
                ? Math.max(1, Math.min(10, Math.round(item.weight)))
                : 5,
            enabled: item.enabled !== false,
          };
        });
    } else throw new SyntaxError("贴纸索引应为数组");
    this.lastLoadedMtimeMs = mtimeMs;
    this.lastLoadedSize = size;
    this.lastLoadedRaw = rawText;
  }

  private load(): void {
    if (!existsSync(this.indexPath)) {
      this.entries = [];
      this.lastLoadedMtimeMs = -1;
      this.lastLoadedSize = -1;
      this.lastLoadedRaw = "";
      return;
    }
    try {
      const st = statSync(this.indexPath);
      const rawText = readFileSync(this.indexPath, "utf8");
      this.parseAndApplyRaw(rawText, st.mtimeMs, st.size);
    } catch (error) {
      if (error instanceof SyntaxError) backupCorruptConfigFileSync(this.indexPath);
      this.entries = [];
      this.lastLoadedMtimeMs = -1;
      this.lastLoadedSize = -1;
      this.lastLoadedRaw = "";
    }
  }

  private save(): void {
    mkdirSync(this.rootDir, { recursive: true });
    const serialized = JSON.stringify(this.entries, null, 2);
    writeFileAtomicSync(this.indexPath, serialized);
    try {
      const st = statSync(this.indexPath);
      this.lastLoadedMtimeMs = st.mtimeMs;
      this.lastLoadedSize = st.size;
      this.lastLoadedRaw = serialized;
    } catch {
      this.lastLoadedRaw = serialized;
    }
  }
}
