// @effect-diagnostics nodeBuiltinImport:off
import * as NodeTimersPromises from "node:timers/promises";
import { ServerConfig } from "../config.ts";
import * as Option from "effect/Option";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { VcsCheckpointStorageError, type VcsError } from "@prismux/core-contracts";
import * as HostProcess from "@prismux/core-shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";

import {
  CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
  type VcsCaptureCheckpointInput,
  type VcsCaptureHeadCheckpointInput,
  type VcsCheckpointOps,
  type VcsDeleteCheckpointRefsInput,
  type VcsDiffCheckpointsInput,
  type VcsListAuthoredPathsInput,
  type VcsRestoreCheckpointInput,
} from "../vcs/VcsDriver.ts";

const isWindows = HostProcess.Platform.defaultValue() === "win32";
const DEFAULT_IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  ".work",
  "dist",
  "build",
  "target",
  "__pycache__",
  ".venv",
  "venv",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  ".parcel-cache",
  ".svelte-kit",
  ".gradle",
  "out",
  "coverage",
]);

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".ico",
  ".mp4",
  ".mov",
  ".avi",
  ".mkv",
  ".webm",
  ".mp3",
  ".wav",
  ".flac",
  ".ogg",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".7z",
  ".rar",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".wasm",
  ".bin",
  ".dat",
  ".db",
  ".sqlite",
  ".sqlite3",
  ".gguf",
  ".safetensors",
  ".onnx",
  ".pt",
  ".pth",
  ".ckpt",
]);

export const NON_GIT_MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MiB
export const NON_GIT_MAX_FILES_SOFT_CAP = 5_000;
export const NON_GIT_WORKSPACE_QUOTA_BYTES = 256 * 1024 * 1024; // 256 MiB
export const NON_GIT_RETENTION_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
const LARGE_BINARY_THRESHOLD_BYTES = 512 * 1024; // 512 KiB when over soft file cap

export interface NonGitSnapshotFileEntry {
  readonly sha256: string;
  readonly size: number;
  readonly mode: number;
  readonly mtimeMs: number;
}

export interface NonGitSnapshotManifest {
  readonly version: 1;
  readonly ref: string;
  readonly createdAt: number;
  readonly skippedCount: number;
  readonly files: Record<string, NonGitSnapshotFileEntry>;
}

interface StatCacheEntry {
  readonly ctimeMs: number;
  readonly mtimeMs: number;
  readonly size: number;
  readonly sha256: string;
}

interface NonGitCheckpointOpsOptions {
  /** Override base storage directory (defaults to `~/.prismux/checkpoints/non-git`). */
  readonly storageRoot?: string;
  readonly baseDir?: string;
  /** Override workspace blob quota in bytes (defaults to 256 MiB). */
  readonly quotaBytes?: number;
  /** Override manifest retention window in ms (defaults to 14 days). */
  readonly retentionMs?: number;
  /** Override clock for deterministic tests. */
  readonly now?: () => number;
}

export function nonGitStorageRoot(baseDir = NodePath.join(NodeOS.homedir(), ".prismux")): string {
  return NodePath.join(baseDir, "checkpoints", "non-git");
}

function normalizeWorkspaceRoot(cwd: string): string {
  const resolved = NodePath.resolve(cwd);
  return isWindows ? resolved.toLowerCase() : resolved;
}

export function workspaceStorageDir(storageRoot: string, cwd: string): string {
  const hash = NodeCrypto.createHash("sha256")
    .update(normalizeWorkspaceRoot(cwd))
    .digest("hex")
    .slice(0, 16);
  return NodePath.join(storageRoot, hash);
}

function manifestKeyForRef(ref: string): string {
  return NodeCrypto.createHash("sha256").update(ref).digest("hex");
}

function blobPathForHash(wsDir: string, sha256: string): string {
  return NodePath.join(wsDir, "blobs", sha256.slice(0, 2), sha256);
}

function manifestPathForRef(wsDir: string, ref: string): string {
  return NodePath.join(wsDir, "manifests", `${manifestKeyForRef(ref)}.json`);
}

function statCachePath(wsDir: string): string {
  return NodePath.join(wsDir, "stat-cache.json");
}

function normalizeRelPath(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

function normalizeExcludePaths(
  excludePaths: ReadonlyArray<string> | undefined,
): ReadonlyArray<string> {
  if (!excludePaths || excludePaths.length === 0) return [];
  return excludePaths
    .map((entry) => normalizeRelPath(entry))
    .filter((entry) => entry.length > 0 && entry !== ".");
}

function isExcludedPath(relPath: string, excludes: ReadonlyArray<string>): boolean {
  for (const prefix of excludes) {
    if (relPath === prefix || relPath.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}

function isBinaryFilename(relPath: string): boolean {
  const ext = NodePath.extname(relPath).toLowerCase();
  return BINARY_EXTENSIONS.has(ext);
}

function isLikelyBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function toVcsError(operation: string, cwd: string, cause: unknown): VcsError {
  return new VcsCheckpointStorageError({
    operation,
    cwd,
    cause,
    stage:
      operation === "captureCheckpoint" || operation === "deleteCheckpointRefs"
        ? "publish"
        : "isolate",
  });
}

async function readJsonSafe<T>(
  filePath: string,
  requiredIfPresent = false,
): Promise<T | undefined> {
  try {
    const raw = await NodeFSP.readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch (cause) {
    if (requiredIfPresent && (cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    return undefined;
  }
}

async function stageFile(target: string, data: string | Buffer, mode = 0o600): Promise<string> {
  const parent = NodePath.dirname(target);
  await NodeFSP.mkdir(parent, { recursive: true });
  const tempPath = NodePath.join(parent, `.pmx-${NodeCrypto.randomUUID()}.tmp`);
  const file = await NodeFSP.open(tempPath, "wx", mode);
  try {
    try {
      await file.writeFile(data);
      if (!isWindows && mode !== 0o600) await file.chmod(mode);
      await file.sync();
    } finally {
      await file.close();
    }
    return tempPath;
  } catch (cause) {
    await NodeFSP.rm(tempPath, { force: true }).catch(() => undefined);
    throw cause;
  }
}

async function writeFileAtomic(filePath: string, content: string | Buffer): Promise<void> {
  const tempPath = await stageFile(filePath, content);
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await NodeFSP.rename(tempPath, filePath);
        break;
      } catch (error) {
        if (
          !isWindows ||
          attempt >= 5 ||
          !["EBUSY", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")
        )
          throw error;
        await NodeTimersPromises.setTimeout(25 * 2 ** attempt);
      }
    }
  } catch (cause) {
    await NodeFSP.rm(tempPath, { force: true }).catch(() => undefined);
    throw cause;
  }
}

async function loadStatCache(wsDir: string): Promise<Map<string, StatCacheEntry>> {
  const parsed = await readJsonSafe<Record<string, StatCacheEntry>>(statCachePath(wsDir));
  const map = new Map<string, StatCacheEntry>();
  if (parsed && typeof parsed === "object") {
    for (const [k, v] of Object.entries(parsed)) {
      if (
        v &&
        typeof v.mtimeMs === "number" &&
        typeof v.ctimeMs === "number" &&
        typeof v.size === "number" &&
        typeof v.sha256 === "string" &&
        /^[0-9a-f]{64}$/.test(v.sha256)
      ) {
        map.set(k, v);
      }
    }
  }
  return map;
}

async function saveStatCache(wsDir: string, cache: Map<string, StatCacheEntry>): Promise<void> {
  const obj = Object.fromEntries(cache);
  try {
    await writeFileAtomic(statCachePath(wsDir), JSON.stringify(obj));
  } catch {
    // Stat cache is purely an acceleration structure.
  }
}

async function ensureBlobStored(wsDir: string, sha256: string, data: Buffer): Promise<void> {
  const dest = blobPathForHash(wsDir, sha256);
  if (await blobExists(wsDir, sha256, data.length)) return;
  try {
    await writeFileAtomic(dest, data);
  } catch (cause) {
    // 两个并发写入可能指向相同的内容。只有完整的普通文件可视为命中。
    if (!(await blobExists(wsDir, sha256, data.length))) throw cause;
  }
}

async function blobExists(wsDir: string, sha256: string, size: number): Promise<boolean> {
  try {
    const st = await NodeFSP.lstat(blobPathForHash(wsDir, sha256));
    return st.isFile() && st.size === size;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    return false;
  }
}

async function scanAndCaptureWorkspace(input: {
  readonly cwd: string;
  readonly wsDir: string;
  readonly ref: string;
  readonly excludes: ReadonlyArray<string>;
  readonly nowMs: number;
  readonly beforeRestore?: boolean;
}): Promise<NonGitSnapshotManifest> {
  const { cwd, wsDir, ref, excludes, nowMs } = input;
  // 恢复前必须以实际内容为准。同长度写入后保留时间戳的文件仍需备份。
  const statCache = input.beforeRestore ? undefined : await loadStatCache(wsDir);
  const nextStatCache = new Map<string, StatCacheEntry>();
  const files: Record<string, NonGitSnapshotFileEntry> = Object.create(null);
  let skippedCount = 0;
  let capturedCount = 0;

  const visit = async (absDir: string, relDir: string): Promise<void> => {
    const entries = await NodeFSP.readdir(absDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        skippedCount += 1;
        continue;
      }
      const relPath = relDir.length === 0 ? entry.name : `${relDir}/${entry.name}`;
      if (isExcludedPath(relPath, excludes)) continue;

      const absPath = NodePath.join(absDir, entry.name);
      if (entry.isDirectory()) {
        if (DEFAULT_IGNORED_DIRS.has(entry.name)) continue;
        await visit(absPath, relPath);
        continue;
      }
      if (!entry.isFile()) continue;

      let stat: NodeFS.Stats;
      try {
        stat = await NodeFSP.lstat(absPath);
      } catch {
        skippedCount += 1;
        continue;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) {
        skippedCount += 1;
        continue;
      }
      if (stat.size > NON_GIT_MAX_FILE_BYTES) {
        skippedCount += 1;
        continue;
      }
      if (
        capturedCount >= NON_GIT_MAX_FILES_SOFT_CAP &&
        (isBinaryFilename(relPath) || stat.size > LARGE_BINARY_THRESHOLD_BYTES)
      ) {
        skippedCount += 1;
        continue;
      }

      const cached = statCache?.get(relPath);
      let sha256: string | undefined;
      if (
        cached !== undefined &&
        cached.mtimeMs === stat.mtimeMs &&
        cached.ctimeMs === stat.ctimeMs &&
        cached.size === stat.size &&
        (await blobExists(wsDir, cached.sha256, cached.size))
      ) {
        sha256 = cached.sha256;
      } else {
        let data: Buffer;
        try {
          data = await NodeFSP.readFile(absPath);
        } catch (cause) {
          if (input.beforeRestore) throw cause;
          skippedCount += 1;
          continue;
        }
        if (data.length !== stat.size) throw new Error("文件在捕获检查点时发生变化");
        sha256 = NodeCrypto.createHash("sha256").update(data).digest("hex");
        await ensureBlobStored(wsDir, sha256, data);
      }

      const entryMeta: NonGitSnapshotFileEntry = {
        sha256,
        size: stat.size,
        mode: stat.mode,
        mtimeMs: stat.mtimeMs,
      };
      files[relPath] = entryMeta;
      nextStatCache.set(relPath, {
        ctimeMs: stat.ctimeMs,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        sha256,
      });
      capturedCount += 1;
    }
  };

  await visit(cwd, "");
  const manifest: NonGitSnapshotManifest = {
    version: 1,
    ref,
    createdAt: nowMs,
    skippedCount,
    files,
  };
  await writeFileAtomic(manifestPathForRef(wsDir, ref), JSON.stringify(manifest));
  await saveStatCache(wsDir, nextStatCache);
  return manifest;
}

function validateManifest(manifest: NonGitSnapshotManifest): void {
  if (
    manifest.version !== 1 ||
    typeof manifest.ref !== "string" ||
    !Number.isFinite(manifest.createdAt) ||
    !manifest.files ||
    typeof manifest.files !== "object" ||
    Array.isArray(manifest.files)
  ) {
    throw new Error("检查点清单格式不正确");
  }
  for (const [path, file] of Object.entries(manifest.files)) {
    const parts = path.split("/");
    if (
      parts.some((part) => !part || part === "." || part === ".." || part.includes("\0")) ||
      parts.slice(0, -1).some((part) => DEFAULT_IGNORED_DIRS.has(part)) ||
      (isWindows && /[\\:]/u.test(path)) ||
      !file ||
      typeof file.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/u.test(file.sha256) ||
      !Number.isSafeInteger(file.size) ||
      file.size < 0 ||
      file.size > NON_GIT_MAX_FILE_BYTES ||
      !Number.isInteger(file.mode)
    )
      throw new Error("检查点包含无效的路径或文件元数据");
  }
}

async function readManifest(
  wsDir: string,
  ref: string,
): Promise<NonGitSnapshotManifest | undefined> {
  const parsed = await readJsonSafe<NonGitSnapshotManifest>(manifestPathForRef(wsDir, ref), true);
  if (parsed === undefined) return undefined;
  validateManifest(parsed);
  if (parsed.ref !== ref) throw new Error("检查点引用不匹配");
  return parsed;
}

// 清单只记录普通文件。恢复前不跟随目录链接，也不覆盖当前快照没有保护的文件。
async function checkRestorePath(
  cwd: string,
  relativePath: string,
  captured: boolean,
): Promise<string> {
  const absolute = NodePath.join(cwd, relativePath);
  let current = cwd;
  for (const segment of relativePath.split("/")) {
    current = NodePath.join(current, segment);
    const stat = await NodeFSP.lstat(current).catch((cause: NodeJS.ErrnoException) => {
      if (cause.code !== "ENOENT") throw cause;
      return null;
    });
    if (!stat) break;
    if (
      stat.isSymbolicLink() ||
      (current === absolute ? !captured || !stat.isFile() : !stat.isDirectory())
    ) {
      throw new Error("检查点目标路径已变化，已停止恢复");
    }
  }
  return absolute;
}

async function restoreFiles(input: {
  cwd: string;
  wsDir: string;
  excludes: ReadonlyArray<string>;
  before: NonGitSnapshotManifest;
  target: NonGitSnapshotManifest;
}): Promise<void> {
  const { cwd, wsDir, excludes, before, target } = input;
  const staged = new Map<string, string>();
  try {
    // 分次读取、校验并落盘，每次只保留一个文件的内容。全部校验完成前不更改工作区原文件。
    for (const [path, file] of Object.entries(target.files)) {
      if (isExcludedPath(path, excludes)) continue;
      const current = before.files[path];
      if (current?.sha256 === file.sha256 && (isWindows || current.mode === file.mode)) continue;
      const dest = await checkRestorePath(cwd, path, current !== undefined);
      const blob = blobPathForHash(wsDir, file.sha256);
      const stat = await NodeFSP.lstat(blob);
      if (!stat.isFile() || stat.size !== file.size) throw new Error("检查点文件不可用");
      const content = await NodeFSP.readFile(blob);
      if (NodeCrypto.createHash("sha256").update(content).digest("hex") !== file.sha256) {
        throw new Error("检查点文件校验失败");
      }
      staged.set(dest, await stageFile(dest, content, file.mode & 0o777));
    }
    for (const [dest, temp] of staged) {
      await NodeFSP.rename(temp, dest);
      staged.delete(dest);
    }
    // 只清理本次安全快照中确实保存成功的文件，忽略未纳入管理的目录及过大的文件。
    for (const path of Object.keys(before.files)) {
      if (Object.hasOwn(target.files, path)) continue;
      const dest = await checkRestorePath(cwd, path, true);
      await NodeFSP.rm(dest, { force: true });
      await pruneEmptyParents(cwd, NodePath.dirname(dest));
    }
  } finally {
    for (const temp of staged.values())
      await NodeFSP.rm(temp, { force: true }).catch(() => undefined);
  }
}

async function pruneEmptyParents(rootCwd: string, startDir: string): Promise<void> {
  const normalizedRoot = NodePath.resolve(rootCwd);
  let current = NodePath.resolve(startDir);
  while (current !== normalizedRoot && current.startsWith(normalizedRoot)) {
    try {
      const entries = await NodeFSP.readdir(current);
      if (entries.length > 0) break;
      await NodeFSP.rmdir(current);
    } catch {
      break;
    }
    const parent = NodePath.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

async function runWorkspaceGarbageCollection(input: {
  readonly wsDir: string;
  readonly quotaBytes: number;
  readonly retentionMs: number;
  readonly nowMs: number;
  readonly protectedManifestKeys?: ReadonlySet<string>;
}): Promise<void> {
  const { wsDir, quotaBytes, retentionMs, nowMs, protectedManifestKeys } = input;
  const manifestsDir = NodePath.join(wsDir, "manifests");
  let manifestNames: ReadonlyArray<string>;
  try {
    manifestNames = await NodeFSP.readdir(manifestsDir);
  } catch {
    return;
  }

  const loaded: Array<{
    readonly fileName: string;
    readonly key: string;
    readonly filePath: string;
    readonly manifest: NonGitSnapshotManifest;
  }> = [];
  for (const name of manifestNames) {
    if (!name.endsWith(".json")) continue;
    const key = name.slice(0, -5);
    const filePath = NodePath.join(manifestsDir, name);
    const manifest = await readJsonSafe<NonGitSnapshotManifest>(filePath);
    // 目录未完整读出时暂停回收，避免把仍被引用的文件当成孤立对象。
    if (!manifest) return;
    try {
      validateManifest(manifest);
    } catch {
      return;
    }
    loaded.push({ fileName: name, key, filePath, manifest });
  }

  // 1. Expire manifests older than retention window (except protected refs).
  const retained: typeof loaded = [];
  for (const item of loaded) {
    const isProtected = protectedManifestKeys?.has(item.key) === true;
    const isExpired = nowMs - item.manifest.createdAt > retentionMs;
    if (isExpired && !isProtected) {
      await NodeFSP.rm(item.filePath, { force: true }).catch(() => undefined);
    } else {
      retained.push(item);
    }
  }

  const computeReferencedHashes = (items: typeof retained): Set<string> => {
    const refs = new Set<string>();
    for (const item of items) {
      for (const file of Object.values(item.manifest.files)) {
        refs.add(file.sha256);
      }
    }
    return refs;
  };

  // 2. Measure all blobs on disk.
  const blobsDir = NodePath.join(wsDir, "blobs");
  const diskBlobs: Array<{
    readonly sha256: string;
    readonly path: string;
    readonly size: number;
  }> = [];
  let totalBlobBytes = 0;
  try {
    const buckets = await NodeFSP.readdir(blobsDir, { withFileTypes: true });
    for (const bucket of buckets) {
      if (!bucket.isDirectory()) continue;
      const bucketDir = NodePath.join(blobsDir, bucket.name);
      const files = await NodeFSP.readdir(bucketDir, { withFileTypes: true }).catch(() => []);
      for (const file of files) {
        if (!file.isFile()) continue;
        const full = NodePath.join(bucketDir, file.name);
        const st = await NodeFSP.stat(full).catch(() => undefined);
        if (!st) continue;
        diskBlobs.push({ sha256: file.name, path: full, size: st.size });
        totalBlobBytes += st.size;
      }
    }
  } catch {
    // No blobs dir yet.
  }

  // 3. If over quota, evict oldest unprotected manifests until referenced bytes fit under quota.
  const sizeByHash = new Map(diskBlobs.map((b) => [b.sha256, b.size]));
  let referenced = computeReferencedHashes(retained);
  let referencedBytes = 0;
  for (const hash of referenced) {
    referencedBytes += sizeByHash.get(hash) ?? 0;
  }
  if (referencedBytes > quotaBytes && retained.length > 1) {
    const sortedOldest = [...retained].sort((a, b) => a.manifest.createdAt - b.manifest.createdAt);
    const evictedKeys = new Set<string>();
    for (const candidate of sortedOldest) {
      if (referencedBytes <= quotaBytes) break;
      if (protectedManifestKeys?.has(candidate.key)) continue;
      evictedKeys.add(candidate.key);
      await NodeFSP.rm(candidate.filePath, { force: true }).catch(() => undefined);
      const remaining = retained.filter((item) => !evictedKeys.has(item.key));
      referenced = computeReferencedHashes(remaining);
      referencedBytes = 0;
      for (const hash of referenced) {
        referencedBytes += sizeByHash.get(hash) ?? 0;
      }
    }
  }

  // 4. Delete unreferenced orphan blobs.
  for (const blob of diskBlobs) {
    if (!referenced.has(blob.sha256)) {
      await NodeFSP.rm(blob.path, { force: true }).catch(() => undefined);
    }
  }
  void totalBlobBytes;
}

function splitLines(text: string): ReadonlyArray<string> {
  if (text.length === 0) return [];
  const normalized = text.replace(/\r\n/g, "\n");
  const raw = normalized.split("\n");
  if (raw.length > 0 && raw[raw.length - 1] === "") {
    raw.pop();
  }
  return raw;
}

function buildUnifiedDiffForText(input: {
  readonly relPath: string;
  readonly oldText: string | null;
  readonly newText: string | null;
  readonly ignoreWhitespace: boolean;
}): { readonly patch: string; readonly added: number; readonly deleted: number } {
  const oldLines = input.oldText === null ? [] : splitLines(input.oldText);
  const newLines = input.newText === null ? [] : splitLines(input.newText);
  const normalizeLine = (line: string) =>
    input.ignoreWhitespace ? line.replace(/\s+/g, " ").trim() : line;

  // Bounded LCS for standard files; fallback to full-hunk diff for very large files.
  const MAX_LCS_CELLS = 400_000;
  type EditOp = { readonly kind: "ctx" | "del" | "add"; readonly line: string };
  const ops: Array<EditOp> = [];

  if (oldLines.length * newLines.length <= MAX_LCS_CELLS) {
    const n = oldLines.length;
    const m = newLines.length;
    const dp = new Int32Array((n + 1) * (m + 1));
    const width = m + 1;
    for (let i = n - 1; i >= 0; i -= 1) {
      const normOld = normalizeLine(oldLines[i]!);
      for (let j = m - 1; j >= 0; j -= 1) {
        if (normOld === normalizeLine(newLines[j]!)) {
          dp[i * width + j] = dp[(i + 1) * width + (j + 1)]! + 1;
        } else {
          const down = dp[(i + 1) * width + j]!;
          const right = dp[i * width + (j + 1)]!;
          dp[i * width + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (normalizeLine(oldLines[i]!) === normalizeLine(newLines[j]!)) {
        ops.push({ kind: "ctx", line: newLines[j]! });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * width + j]! >= dp[i * width + (j + 1)]!) {
        ops.push({ kind: "del", line: oldLines[i]! });
        i += 1;
      } else {
        ops.push({ kind: "add", line: newLines[j]! });
        j += 1;
      }
    }
    while (i < n) {
      ops.push({ kind: "del", line: oldLines[i]! });
      i += 1;
    }
    while (j < m) {
      ops.push({ kind: "add", line: newLines[j]! });
      j += 1;
    }
  } else {
    for (const line of oldLines) ops.push({ kind: "del", line });
    for (const line of newLines) ops.push({ kind: "add", line });
  }

  let added = 0;
  let deleted = 0;
  for (const op of ops) {
    if (op.kind === "add") added += 1;
    else if (op.kind === "del") deleted += 1;
  }
  if (added === 0 && deleted === 0) {
    return { patch: "", added: 0, deleted: 0 };
  }

  const headerLines = [`diff --git a/${input.relPath} b/${input.relPath}`];
  if (input.oldText === null) {
    headerLines.push("new file mode 100644", "--- /dev/null", `+++ b/${input.relPath}`);
  } else if (input.newText === null) {
    headerLines.push("deleted file mode 100644", `--- a/${input.relPath}`, "+++ /dev/null");
  } else {
    headerLines.push(`--- a/${input.relPath}`, `+++ b/${input.relPath}`);
  }

  const CONTEXT = 3;
  const changedIndices: Array<number> = [];
  for (let idx = 0; idx < ops.length; idx += 1) {
    if (ops[idx]!.kind !== "ctx") changedIndices.push(idx);
  }

  const hunks: Array<string> = [];
  let groupStartIdx = 0;
  while (groupStartIdx < changedIndices.length) {
    let start = Math.max(0, changedIndices[groupStartIdx]! - CONTEXT);
    let end = Math.min(ops.length - 1, changedIndices[groupStartIdx]! + CONTEXT);
    let nextGroup = groupStartIdx + 1;
    while (nextGroup < changedIndices.length && changedIndices[nextGroup]! - CONTEXT <= end + 1) {
      end = Math.min(ops.length - 1, changedIndices[nextGroup]! + CONTEXT);
      nextGroup += 1;
    }

    let oldLineNum = 1;
    let newLineNum = 1;
    for (let k = 0; k < start; k += 1) {
      if (ops[k]!.kind !== "add") oldLineNum += 1;
      if (ops[k]!.kind !== "del") newLineNum += 1;
    }
    let oldCount = 0;
    let newCount = 0;
    const body: Array<string> = [];
    for (let k = start; k <= end; k += 1) {
      const op = ops[k]!;
      if (op.kind === "ctx") {
        oldCount += 1;
        newCount += 1;
        body.push(` ${op.line}`);
      } else if (op.kind === "del") {
        oldCount += 1;
        body.push(`-${op.line}`);
      } else {
        newCount += 1;
        body.push(`+${op.line}`);
      }
    }
    const oldStartHeader = oldCount === 0 ? Math.max(0, oldLineNum - 1) : oldLineNum;
    const newStartHeader = newCount === 0 ? Math.max(0, newLineNum - 1) : newLineNum;
    hunks.push(`@@ -${oldStartHeader},${oldCount} +${newStartHeader},${newCount} @@`);
    hunks.push(...body);
    groupStartIdx = nextGroup;
  }

  return {
    patch: `${headerLines.join("\n")}\n${hunks.join("\n")}\n`,
    added,
    deleted,
  };
}

/**
 * Checks whether a local path is a real non-root directory eligible for non-Git shadow snapshots.
 */
export async function isEligibleNonGitDirectory(cwd: string): Promise<boolean> {
  const trimmed = cwd.trim();
  if (trimmed.length === 0) return false;
  const resolved = NodePath.resolve(trimmed);
  // Refuse snapshotting filesystem roots (e.g., C:\ or /) or user home directly.
  if (NodePath.dirname(resolved) === resolved) return false;
  if (normalizeWorkspaceRoot(resolved) === normalizeWorkspaceRoot(NodeOS.homedir())) return false;
  try {
    const stat = await NodeFSP.stat(resolved);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Content-addressed shadow snapshot engine implementing `VcsCheckpointOps` for non-Git
 * workspaces (modeled after Cursor Shadow Checkpoints / Claude Code File History / VS Code
 * Local History): deduplicated SHA-256 blobs, mtime+size stat cache, automatic pre-rewind
 * safety snapshots, minimal atomic file restoration, unified diff generation, and quota GC.
 */
export function makeNonGitCheckpointOps(
  options: NonGitCheckpointOpsOptions = {},
): VcsCheckpointOps {
  // 工厂在服务创建时同步调用，执行操作时才可读取当前服务的数据目录。
  if (options.storageRoot === undefined && options.baseDir === undefined) {
    const ops = Effect.map(Effect.serviceOption(ServerConfig), (config) =>
      makeNonGitCheckpointOps(
        Option.isSome(config)
          ? { ...options, baseDir: config.value.baseDir }
          : { ...options, storageRoot: nonGitStorageRoot() },
      ),
    );
    return {
      captureCheckpoint: (input) => Effect.flatMap(ops, (x) => x.captureCheckpoint(input)),
      resolveCleanHead: (cwd) => Effect.flatMap(ops, (x) => x.resolveCleanHead(cwd)),
      captureHeadCheckpoint: (input) => Effect.flatMap(ops, (x) => x.captureHeadCheckpoint(input)),
      hasCheckpointRef: (input) => Effect.flatMap(ops, (x) => x.hasCheckpointRef(input)),
      restoreCheckpoint: (input) => Effect.flatMap(ops, (x) => x.restoreCheckpoint(input)),
      diffCheckpoints: (input) => Effect.flatMap(ops, (x) => x.diffCheckpoints(input)),
      listAuthoredPaths: (input) => Effect.flatMap(ops, (x) => x.listAuthoredPaths(input)),
      deleteCheckpointRefs: (input) => Effect.flatMap(ops, (x) => x.deleteCheckpointRefs(input)),
    };
  }
  const storageRoot = options.storageRoot ?? nonGitStorageRoot(options.baseDir);
  const roots =
    options.storageRoot === undefined
      ? new Set([storageRoot, nonGitStorageRoot()])
      : new Set([storageRoot]);
  const locate = async (cwd: string, ref: string) => {
    for (const root of roots) {
      const dir = workspaceStorageDir(root, cwd);
      const manifest = await readManifest(dir, ref);
      if (manifest) return { dir, manifest };
    }
    return { dir: workspaceStorageDir(storageRoot, cwd), manifest: undefined };
  };
  const quotaBytes = options.quotaBytes ?? NON_GIT_WORKSPACE_QUOTA_BYTES;
  const retentionMs = options.retentionMs ?? NON_GIT_RETENTION_MS;
  const currentTime = options.now ? Effect.sync(options.now) : Clock.currentTimeMillis;

  const captureCheckpoint = (input: VcsCaptureCheckpointInput): Effect.Effect<void, VcsError> =>
    Effect.flatMap(currentTime, (nowMs) =>
      Effect.tryPromise({
        try: async () => {
          const wsDir = workspaceStorageDir(storageRoot, input.cwd);
          const excludes = normalizeExcludePaths(input.excludePaths);
          await scanAndCaptureWorkspace({
            cwd: input.cwd,
            wsDir,
            ref: String(input.checkpointRef),
            excludes,
            nowMs,
          });
          await runWorkspaceGarbageCollection({
            wsDir,
            quotaBytes,
            retentionMs,
            nowMs,
            protectedManifestKeys: new Set([manifestKeyForRef(String(input.checkpointRef))]),
          });
        },
        catch: (cause) => toVcsError("captureCheckpoint", input.cwd, cause),
      }),
    );

  const resolveCleanHead = (_cwd: string): Effect.Effect<string | null, VcsError> =>
    Effect.succeed(null);

  const captureHeadCheckpoint = (
    input: VcsCaptureHeadCheckpointInput,
  ): Effect.Effect<void, VcsError> =>
    captureCheckpoint({
      cwd: input.cwd,
      checkpointRef: input.checkpointRef,
    });

  const hasCheckpointRef = (
    input: Omit<VcsRestoreCheckpointInput, "fallbackToHead">,
  ): Effect.Effect<boolean, VcsError> =>
    Effect.tryPromise({
      try: async () => {
        const { manifest } = await locate(input.cwd, String(input.checkpointRef));
        return manifest !== undefined;
      },
      catch: (cause) => toVcsError("hasCheckpointRef", input.cwd, cause),
    });

  const restoreCheckpoint = (input: VcsRestoreCheckpointInput): Effect.Effect<boolean, VcsError> =>
    Effect.flatMap(currentTime, (nowMs) =>
      Effect.tryPromise({
        try: async () => {
          const targetRef = String(input.checkpointRef);
          const { dir: wsDir, manifest: targetManifest } = await locate(input.cwd, targetRef);
          if (targetManifest === undefined) {
            return false;
          }
          const excludes = normalizeExcludePaths(input.excludePaths);

          // Always take an automatic `pre-rewind` safety snapshot before modifying any workspace files.
          const safetyRef = `pre-rewind:${nowMs}:${NodeCrypto.randomUUID()}`;
          const before = await scanAndCaptureWorkspace({
            cwd: input.cwd,
            wsDir: workspaceStorageDir(storageRoot, input.cwd),
            ref: safetyRef,
            beforeRestore: true,
            excludes,
            nowMs,
          });

          await restoreFiles({ cwd: input.cwd, wsDir, excludes, before, target: targetManifest });
          return true;
        },
        catch: (cause) => toVcsError("restoreCheckpoint", input.cwd, cause),
      }),
    );

  const diffCheckpoints = (input: VcsDiffCheckpointsInput): Effect.Effect<string, VcsError> =>
    Effect.tryPromise({
      try: async () => {
        if (input.filePaths !== undefined && input.filePaths.length === 0) {
          return "";
        }
        const { dir: fromDir, manifest: fromManifest } = await locate(
          input.cwd,
          String(input.fromCheckpointRef),
        );
        const { dir: toDir, manifest: toManifest } = await locate(
          input.cwd,
          String(input.toCheckpointRef),
        );
        if (fromManifest === undefined && toManifest === undefined) {
          return "";
        }
        const fromFiles = fromManifest?.files ?? {};
        const toFiles = toManifest?.files ?? {};
        const excludes = normalizeExcludePaths(input.excludePaths);
        const fileFilter =
          input.filePaths === undefined
            ? null
            : new Set(input.filePaths.map((p) => normalizeRelPath(p)));

        const allPaths = Array.from(
          new Set([...Object.keys(fromFiles), ...Object.keys(toFiles)]),
        ).sort();
        const maxBytes = input.maxOutputBytes ?? CHECKPOINT_DIFF_MAX_OUTPUT_BYTES;
        const format = input.format ?? "patch";
        const chunks: Array<string> = [];
        let totalBytes = 0;

        for (const relPath of allPaths) {
          if (isExcludedPath(relPath, excludes)) continue;
          if (fileFilter !== null && !fileFilter.has(relPath)) continue;
          const fromEntry = fromFiles[relPath];
          const toEntry = toFiles[relPath];
          if (fromEntry?.sha256 === toEntry?.sha256) continue;

          const fromBuf =
            fromEntry === undefined
              ? null
              : await NodeFSP.readFile(blobPathForHash(fromDir, fromEntry.sha256)).catch(
                  () => null,
                );
          const toBuf =
            toEntry === undefined
              ? null
              : await NodeFSP.readFile(blobPathForHash(toDir, toEntry.sha256)).catch(() => null);

          const isBinary =
            isBinaryFilename(relPath) ||
            (fromBuf !== null && isLikelyBinaryBuffer(fromBuf)) ||
            (toBuf !== null && isLikelyBinaryBuffer(toBuf));

          let chunk = "";
          if (isBinary) {
            chunk =
              format === "numstat"
                ? `-\t-\t${relPath}\n`
                : `diff --git a/${relPath} b/${relPath}\nBinary files ${fromBuf ? `a/${relPath}` : "/dev/null"} and ${toBuf ? `b/${relPath}` : "/dev/null"} differ\n`;
          } else {
            const diff = buildUnifiedDiffForText({
              relPath,
              oldText: fromBuf === null ? null : fromBuf.toString("utf8"),
              newText: toBuf === null ? null : toBuf.toString("utf8"),
              ignoreWhitespace: input.ignoreWhitespace,
            });
            if (diff.added === 0 && diff.deleted === 0) continue;
            chunk =
              format === "numstat" ? `${diff.added}\t${diff.deleted}\t${relPath}\n` : diff.patch;
          }

          const chunkBytes = Buffer.byteLength(chunk, "utf8");
          if (totalBytes + chunkBytes > maxBytes) {
            break;
          }
          chunks.push(chunk);
          totalBytes += chunkBytes;
        }
        return chunks.join("");
      },
      catch: (cause) => toVcsError("diffCheckpoints", input.cwd, cause),
    });

  const listAuthoredPaths = (
    input: VcsListAuthoredPathsInput,
  ): Effect.Effect<ReadonlySet<string> | null, VcsError> =>
    Effect.tryPromise({
      try: async () => {
        const { manifest: fromManifest } = await locate(input.cwd, String(input.fromCheckpointRef));
        const { manifest: toManifest } = await locate(input.cwd, String(input.toCheckpointRef));
        if (fromManifest === undefined || toManifest === undefined) {
          return null;
        }
        const changed = new Set<string>();
        const allPaths = new Set([
          ...Object.keys(fromManifest.files),
          ...Object.keys(toManifest.files),
        ]);
        for (const relPath of allPaths) {
          if (fromManifest.files[relPath]?.sha256 !== toManifest.files[relPath]?.sha256) {
            changed.add(relPath);
          }
        }
        return changed;
      },
      catch: (cause) => toVcsError("listAuthoredPaths", input.cwd, cause),
    });

  const deleteCheckpointRefs = (
    input: VcsDeleteCheckpointRefsInput,
  ): Effect.Effect<void, VcsError> =>
    Effect.flatMap(currentTime, (nowMs) =>
      Effect.tryPromise({
        try: async () => {
          for (const root of roots) {
            const wsDir = workspaceStorageDir(root, input.cwd);
            if (!(await NodeFSP.stat(wsDir).catch(() => undefined))?.isDirectory()) continue;
            for (const ref of input.checkpointRefs) {
              await NodeFSP.rm(manifestPathForRef(wsDir, String(ref)), { force: true }).catch(
                () => undefined,
              );
            }
            await runWorkspaceGarbageCollection({
              wsDir,
              quotaBytes,
              retentionMs,
              nowMs,
            });
          }
        },
        catch: (cause) => toVcsError("deleteCheckpointRefs", input.cwd, cause),
      }),
    );

  return {
    captureCheckpoint,
    resolveCleanHead,
    captureHeadCheckpoint,
    hasCheckpointRef,
    restoreCheckpoint,
    diffCheckpoints,
    listAuthoredPaths,
    deleteCheckpointRefs,
  };
}
