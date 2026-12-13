// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";

import type {
  OrchestrationV2ContextInjectionCatalogEntry,
  OrchestrationV2ContextInjectionFileChange,
  OrchestrationV2ContextInjectionForm,
  OrchestrationV2ContextInjectionSection,
  OrchestrationV2ContextInjectionSourceKind,
  TurnTokenUsage,
} from "@prismux/core-contracts";
import { estimateContextTextTokens } from "@prismux/core-shared/contextTokens";
import * as HostProcess from "@prismux/core-shared/HostProcess";
import {
  mergeContextInjectionSkills,
  type TrackedContextInjectionPayload,
} from "@prismux/provider-core/server/contextInjectionTracker";
import { totalTokens, type UsageRecord } from "@prismux/provider-core/server/usage";

import { resolveDshDesktopHome } from "./dshLocal.ts";

const ZSTD_MAGIC = 0xfd2fb528;
const MAX_SESSION_FILE_CACHE_ENTRIES = 512;
const DEFAULT_DSH_USAGE_FILE_CACHE_MAX_ENTRIES = 500;
const DSH_SCAN_CONCURRENCY = 4;
const CHILD_DISCOVERY_MIN_INTERVAL_MS = 500;
const DEFAULT_FINAL_SETTLE_WAIT_MS = 260;
const FINAL_SETTLE_POLL_INTERVAL_MS = 40;
const MIN_STEP_DECODE_MS = 50;
const MAX_PLAUSIBLE_DECODE_TPS = 2_000;
const MAX_SINGLE_PACKET_OUTPUT_TOKENS = 20;
const MIN_PARTIAL_DECODE_TOKENS = 20;
const MIN_PARTIAL_DECODE_COVERAGE = 0.5;
export const DSH_USAGE_DISK_CACHE_SCHEMA_VERSION = 2 as const;
export const DSH_USAGE_DISK_CACHE_FILE_NAME = "dsh-usage-cache-v2.json";
const LEGACY_DSH_USAGE_DISK_CACHE_FILE_NAME = "dsh-usage-cache-v1.json";
const zstdDecompressAsync = NodeUtil.promisify(NodeZlib.zstdDecompress);

/** Byte range occupied by one structurally complete RFC 8878 Zstandard frame. */
export interface ZstdFrameRange {
  readonly start: number;
  readonly end: number;
}

/** Structural scan result for a concatenated Zstandard stream. */
export interface ZstdFrameScan {
  readonly frames: ReadonlyArray<ZstdFrameRange>;
  /** Start offset of an incomplete/in-progress final frame, when EOF interrupts one. */
  readonly tornStart?: number;
}

/**
 * Locates complete RFC 8878 Zstd frames without decompressing; reports `tornStart` on truncated tail.
 */
export function scanZstdFrames(
  buffer: Buffer,
  maxFrames = Number.POSITIVE_INFINITY,
): ZstdFrameScan {
  const frames: Array<ZstdFrameRange> = [];
  let offset = 0;

  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) {
      return { frames, tornStart: start };
    }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`corrupt Zstandard session log: invalid frame magic at byte ${offset}`);
    }
    offset += 4;

    if (offset === buffer.length) {
      return { frames, tornStart: start };
    }
    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    if ((descriptor & 0x18) !== 0) {
      throw new Error(
        `corrupt Zstandard session log: reserved frame-header bit at byte ${offset - 1}`,
      );
    }

    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 0x04) !== 0;
    const dictionaryFlag = descriptor & 0x03;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buffer.length - offset < remainingHeaderBytes) {
      return { frames, tornStart: start };
    }
    offset += remainingHeaderBytes;

    for (;;) {
      if (buffer.length - offset < 3) {
        return { frames, tornStart: start };
      }
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 0x03;
      const blockSize = blockHeader >>> 3;
      if (blockType === 0x03) {
        throw new Error(`corrupt Zstandard session log: reserved block type at byte ${offset - 3}`);
      }
      const payloadBytes = blockType === 0x01 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) {
        return { frames, tornStart: start };
      }
      offset += payloadBytes;
      if (lastBlock) break;
    }

    if (checksum) {
      if (buffer.length - offset < 4) {
        return { frames, tornStart: start };
      }
      offset += 4;
    }
    frames.push({ start, end: offset });
    if (frames.length === maxFrames) {
      return { frames };
    }
  }

  return { frames };
}

/**
 * Decompresses one complete Zstandard frame. On Node 24 Windows, passing a shared
 * `Buffer.subarray` view into `zstdDecompressSync` can intermittently raise
 * `ZSTD_error_checksum_wrong`, so a failed view decode retries once on a copied buffer.
 */
function decompressZstdFrameSafe(buffer: Buffer, start: number, end: number): Buffer | undefined {
  const view = buffer.subarray(start, end);
  try {
    return NodeZlib.zstdDecompressSync(view);
  } catch {
    try {
      return NodeZlib.zstdDecompressSync(Buffer.from(view));
    } catch {
      return undefined;
    }
  }
}

async function decompressZstdFrameSafeAsync(
  buffer: Buffer,
  start: number,
  end: number,
): Promise<Buffer | undefined> {
  const view = buffer.subarray(start, end);
  try {
    return await zstdDecompressAsync(view);
  } catch {
    try {
      return await zstdDecompressAsync(Buffer.from(view));
    } catch {
      return undefined;
    }
  }
}

export interface DecodedDshSessionJsonl {
  readonly records: ReadonlyArray<Record<string, unknown>>;
  readonly tornFrame: boolean;
}

function parseJsonlText(text: string, initialTornFrame: boolean): DecodedDshSessionJsonl {
  let tornFrame = initialTornFrame;
  const records: Array<Record<string, unknown>> = [];
  const len = text.length;
  let pos = 0;
  while (pos <= len) {
    const nl = text.indexOf("\n", pos);
    const isLast = nl === -1;
    const rawEnd = isLast ? len : nl;
    const end = rawEnd > pos && text.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
    const line = text.slice(pos, end).trim();
    if (line.length > 0) {
      try {
        const parsed = JSON.parse(line) as unknown;
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          records.push(parsed as Record<string, unknown>);
        }
      } catch {
        if (isLast) {
          tornFrame = true;
        }
      }
    }
    if (isLast) break;
    pos = nl + 1;
  }
  return { records, tornFrame };
}

function decodeDshSessionJsonlInternal(buf: Buffer): DecodedDshSessionJsonl {
  if (buf.length === 0) {
    return { records: [], tornFrame: false };
  }

  let text = "";
  let tornFrame = false;

  if (buf.length >= 4 && buf.readUInt32LE(0) === ZSTD_MAGIC) {
    let scan: ZstdFrameScan;
    try {
      scan = scanZstdFrames(buf);
    } catch {
      return { records: [], tornFrame: true };
    }
    tornFrame = scan.tornStart !== undefined;
    const chunks: Array<string> = [];
    for (const frame of scan.frames) {
      const decoded = decompressZstdFrameSafe(buf, frame.start, frame.end);
      if (decoded === undefined) {
        tornFrame = true;
        break;
      }
      chunks.push(decoded.toString("utf8"));
    }
    text = chunks.join("");
  } else {
    text = buf.toString("utf8");
  }

  return parseJsonlText(text, tornFrame);
}

async function decodeDshSessionJsonlInternalAsync(buf: Buffer): Promise<DecodedDshSessionJsonl> {
  if (buf.length === 0) {
    return { records: [], tornFrame: false };
  }

  let text = "";
  let tornFrame = false;

  if (buf.length >= 4 && buf.readUInt32LE(0) === ZSTD_MAGIC) {
    let scan: ZstdFrameScan;
    try {
      scan = scanZstdFrames(buf);
    } catch {
      return { records: [], tornFrame: true };
    }
    tornFrame = scan.tornStart !== undefined;
    const chunks: Array<string> = [];
    for (const frame of scan.frames) {
      const decoded = await decompressZstdFrameSafeAsync(buf, frame.start, frame.end);
      if (decoded === undefined) {
        tornFrame = true;
        break;
      }
      chunks.push(decoded.toString("utf8"));
    }
    text = chunks.join("");
  } else {
    text = buf.toString("utf8");
  }

  return parseJsonlText(text, tornFrame);
}

/**
 * Decodes a DSH session log buffer (concatenated multi-frame `.jsonl.zstd` or plain `.jsonl`)
 * into parsed JSONL records, safely ignoring any torn/in-progress final frame or line.
 */
export function decodeDshSessionJsonl(buf: Buffer): ReadonlyArray<Record<string, unknown>> {
  return decodeDshSessionJsonlInternal(buf).records;
}

function readEnvValue(
  env: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform !== "win32") {
    const raw = env[name]?.trim();
    return raw && raw.length > 0 ? raw : undefined;
  }
  const target = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === target) {
      const trimmed = value?.trim();
      if (trimmed && trimmed.length > 0) return trimmed;
    }
  }
  return undefined;
}

function expandTildePath(
  rawPath: string,
  homeDir: string,
  pathApi: typeof NodePath.win32 | typeof NodePath.posix,
): string {
  if (rawPath === "~") return homeDir;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return pathApi.join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

function resolveEnvHome(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  if (platform === "win32") {
    const userProfile = readEnvValue(env, "USERPROFILE", platform);
    if (userProfile) return userProfile;
    const homeDrive = readEnvValue(env, "HOMEDRIVE", platform);
    const homePath = readEnvValue(env, "HOMEPATH", platform);
    if (homeDrive && homePath) return `${homeDrive}${homePath}`;
  }
  return readEnvValue(env, "HOME", platform);
}

/**
 * Resolves the DeepSeek Harness home directory (`DSH_HOME` → `<homeDir>/.dsh`).
 * When `DSH_HOME` is unset and `homeDir` matches the host environment home (or is omitted),
 * also respects DSH Desktop's `desktop-next-last-home.json` override if present on disk.
 */
export function resolveDshHomeDir(
  env: NodeJS.ProcessEnv = HostProcess.Environment.defaultValue(),
  homeDir?: string,
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
): string {
  const pathApi = platform === "win32" ? NodePath.win32 : NodePath.posix;
  const envHome = resolveEnvHome(env, platform);
  const resolvedHome =
    homeDir && homeDir.trim().length > 0 ? homeDir.trim() : (envHome ?? NodeOS.homedir());

  const resolvePathPreservingDrive = (value: string) =>
    platform !== "win32" && /^[A-Za-z]:[\\/]/u.test(value) ? value : pathApi.resolve(value);

  const explicit = readEnvValue(env, "DSH_HOME", platform);
  if (explicit !== undefined) {
    return resolvePathPreservingDrive(expandTildePath(explicit, resolvedHome, pathApi));
  }

  const normalizeForCompare = (value: string) =>
    platform === "win32" ? pathApi.resolve(value).toLowerCase() : resolvePathPreservingDrive(value);
  const homeMatchesEnv =
    homeDir === undefined ||
    (envHome !== undefined && normalizeForCompare(resolvedHome) === normalizeForCompare(envHome));
  if (homeMatchesEnv) {
    const desktopHome = resolveDshDesktopHome(env, platform);
    if (desktopHome !== undefined) {
      return resolvePathPreservingDrive(desktopHome);
    }
  }

  return pathApi.join(resolvedHome, ".dsh");
}

/**
 * Encodes a session ID as a single filesystem-safe path segment, matching
 * `@deepseek-ai/dsh-session-persistence-jsonl/src/format.ts#encodeSegment`.
 */
export function encodeDshSegment(raw: string): string {
  if (raw.length === 0) return "_empty";
  if (raw === ".") return "~002E";
  if (raw === "..") return "~002E~002E";
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch !== "~" && /^[A-Za-z0-9._-]$/u.test(ch)) {
      out += ch;
    } else {
      out += `~${code.toString(16).toUpperCase().padStart(4, "0")}`;
    }
  }
  return out;
}

/**
 * Encodes a workspace `cwd` into DSH's project directory name (`--D-Fish-code-Prismux--`),
 * matching `@deepseek-ai/dsh-session-persistence-jsonl/src/format.ts#projectKey`.
 */
export function encodeDshProjectKey(cwd: string): string {
  if (cwd.length === 0) return "_no-cwd";
  let readable = "";
  let separatorRun = false;
  for (let i = 0; i < cwd.length; i += 1) {
    const code = cwd.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch === "/" || ch === "\\" || ch === ":") {
      if (!separatorRun) readable += "-";
      separatorRun = true;
    } else if (ch !== "~" && /^[A-Za-z0-9._-]$/u.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, "0")}`;
      separatorRun = false;
    }
  }
  const slug = readable.replace(/^-+/u, "") || "root";
  return `--${slug.slice(0, 251)}--`;
}

const SESSION_FILE_PATTERN = /^session(?:\.v([1-9]\d*))?\.jsonl(\.zstd)?$/u;

interface SessionLogCandidate {
  readonly filePath: string;
  readonly version: number;
  readonly compressed: boolean;
}

function parseSessionLogCandidate(
  dirPath: string,
  fileName: string,
): SessionLogCandidate | undefined {
  const match = SESSION_FILE_PATTERN.exec(fileName);
  if (match === null) return undefined;
  const version = match[1] === undefined ? 0 : Number.parseInt(match[1], 10);
  return {
    filePath: NodePath.join(dirPath, fileName),
    version,
    compressed: match[2] === ".zstd",
  };
}

function findBestSessionFileInDir(sessionDirPath: string): string | undefined {
  // Fast probe for canonical current-generation files before readdir.
  for (const preferred of ["session.v4.jsonl.zstd", "session.v4.jsonl"] as const) {
    const candidate = NodePath.join(sessionDirPath, preferred);
    try {
      if (NodeFS.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore
    }
  }
  let entries: ReadonlyArray<string>;
  try {
    entries = NodeFS.readdirSync(sessionDirPath);
  } catch {
    return undefined;
  }
  let best: SessionLogCandidate | undefined;
  for (const name of entries) {
    const candidate = parseSessionLogCandidate(sessionDirPath, name);
    if (candidate === undefined) continue;
    try {
      if (!NodeFS.statSync(candidate.filePath).isFile()) continue;
    } catch {
      continue;
    }
    if (
      best === undefined ||
      candidate.version > best.version ||
      (candidate.version === best.version && candidate.compressed && !best.compressed)
    ) {
      best = candidate;
    }
  }
  return best?.filePath;
}

interface BestSessionFileMatch {
  readonly filePath: string;
  readonly stat: NodeFS.Stats;
}

async function findBestSessionFileInDirAsync(
  sessionDirPath: string,
): Promise<BestSessionFileMatch | undefined> {
  for (const preferred of ["session.v4.jsonl.zstd", "session.v4.jsonl"] as const) {
    const candidate = NodePath.join(sessionDirPath, preferred);
    try {
      const stat = await NodeFSP.stat(candidate);
      if (stat.isFile()) {
        return { filePath: candidate, stat };
      }
    } catch {
      // ignore
    }
  }
  let entries: ReadonlyArray<string>;
  try {
    entries = await NodeFSP.readdir(sessionDirPath);
  } catch {
    return undefined;
  }
  let best: (SessionLogCandidate & { readonly stat: NodeFS.Stats }) | undefined;
  for (const name of entries) {
    const candidate = parseSessionLogCandidate(sessionDirPath, name);
    if (candidate === undefined) continue;
    let stat: NodeFS.Stats;
    try {
      stat = await NodeFSP.stat(candidate.filePath);
      if (!stat.isFile()) continue;
    } catch {
      continue;
    }
    if (
      best === undefined ||
      candidate.version > best.version ||
      (candidate.version === best.version && candidate.compressed && !best.compressed)
    ) {
      best = { ...candidate, stat };
    }
  }
  return best === undefined ? undefined : { filePath: best.filePath, stat: best.stat };
}

const sessionFileCache = new Map<string, string>();

function cacheSessionFile(cacheKey: string, filePath: string): void {
  if (sessionFileCache.size >= MAX_SESSION_FILE_CACHE_ENTRIES) {
    const firstKey = sessionFileCache.keys().next().value;
    if (firstKey !== undefined) {
      sessionFileCache.delete(firstKey);
    }
  }
  sessionFileCache.set(cacheKey, filePath);
}

/**
 * Locates the session JSONL(.zstd) file for `sessionId` under `<dshHome>/sessions`
 * via encoded `cwd` fast path, in-memory cache, and fallback project-directory scan.
 */
export function findDshSessionFile(
  dshHome: string,
  sessionId: string,
  cwd?: string,
): string | undefined {
  const trimmedId = sessionId.trim();
  if (trimmedId.length === 0) return undefined;

  const sessionsRoot = NodePath.join(dshHome, "sessions");
  const cacheKey = `${sessionsRoot}\0${trimmedId}`;
  const cached = sessionFileCache.get(cacheKey);
  if (cached !== undefined) {
    try {
      if (NodeFS.statSync(cached).isFile()) {
        return cached;
      }
    } catch {
      sessionFileCache.delete(cacheKey);
    }
  }

  const encodedId = encodeDshSegment(trimmedId);
  const idCandidates = encodedId === trimmedId ? [encodedId] : [encodedId, trimmedId];

  // 1. Fast path via encoded cwd + _no-cwd
  const fastProjectKeys: Array<string> = [];
  if (cwd && cwd.trim().length > 0) {
    fastProjectKeys.push(encodeDshProjectKey(cwd.trim()));
    const resolvedCwd = NodePath.resolve(cwd.trim());
    const resolvedKey = encodeDshProjectKey(resolvedCwd);
    if (!fastProjectKeys.includes(resolvedKey)) {
      fastProjectKeys.push(resolvedKey);
    }
  }
  fastProjectKeys.push("_no-cwd");

  for (const projectKey of fastProjectKeys) {
    for (const idSegment of idCandidates) {
      const found = findBestSessionFileInDir(NodePath.join(sessionsRoot, projectKey, idSegment));
      if (found !== undefined) {
        cacheSessionFile(cacheKey, found);
        return found;
      }
    }
  }

  // 2. Fallback scan across all project directories in `<dshHome>/sessions`
  let projectDirs: ReadonlyArray<string>;
  try {
    projectDirs = NodeFS.readdirSync(sessionsRoot);
  } catch {
    return undefined;
  }
  const checkedFast = new Set(fastProjectKeys);
  for (const projectKey of projectDirs) {
    if (checkedFast.has(projectKey)) continue;
    for (const idSegment of idCandidates) {
      const found = findBestSessionFileInDir(NodePath.join(sessionsRoot, projectKey, idSegment));
      if (found !== undefined) {
        cacheSessionFile(cacheKey, found);
        return found;
      }
    }
  }

  return undefined;
}

function isPathStrictlyInside(parentDir: string, candidatePath: string): boolean {
  const resolvedParent = NodePath.resolve(parentDir);
  const resolvedCandidate = NodePath.resolve(candidatePath);
  const relative = NodePath.relative(resolvedParent, resolvedCandidate);
  return (
    relative.length > 0 &&
    relative !== "." &&
    !relative.startsWith("..") &&
    !NodePath.isAbsolute(relative)
  );
}

function isSafeSingleSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment.length <= 255 &&
    segment !== "." &&
    segment !== ".." &&
    !segment.includes("/") &&
    !segment.includes("\\") &&
    !segment.includes("\0")
  );
}

export interface DshLocalSessionDeletionResult {
  readonly deleted: boolean;
  readonly deletedPaths: ReadonlyArray<string>;
}

/**
 * Deletes a persisted DSH local session directory under `<dshHome>/sessions/<projectKey>/<sessionId>`
 * with strict containment, non-symlink (`lstatSync`), `realpathSync`, and session-log marker checks.
 */
export function deleteDshLocalSession(
  dshHome: string,
  sessionId: string,
  cwd?: string,
): DshLocalSessionDeletionResult {
  const trimmedId = sessionId.trim();
  if (!isSafeSingleSegment(trimmedId)) {
    return { deleted: false, deletedPaths: [] };
  }

  const sessionsRoot = NodePath.resolve(dshHome, "sessions");
  let rootStat: NodeFS.Stats;
  let realSessionsRoot: string;
  try {
    rootStat = NodeFS.lstatSync(sessionsRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return { deleted: false, deletedPaths: [] };
    }
    realSessionsRoot = NodeFS.realpathSync(sessionsRoot);
  } catch {
    return { deleted: false, deletedPaths: [] };
  }

  const encodedId = encodeDshSegment(trimmedId);
  const idCandidates = Array.from(
    new Set([encodedId, trimmedId].filter((segment) => isSafeSingleSegment(segment))),
  );
  if (idCandidates.length === 0) {
    return { deleted: false, deletedPaths: [] };
  }

  const projectKeys: Array<string> = [];
  if (cwd && cwd.trim().length > 0) {
    projectKeys.push(encodeDshProjectKey(cwd.trim()));
    const resolvedCwd = NodePath.resolve(cwd.trim());
    const resolvedKey = encodeDshProjectKey(resolvedCwd);
    if (!projectKeys.includes(resolvedKey)) {
      projectKeys.push(resolvedKey);
    }
  }
  projectKeys.push("_no-cwd");

  try {
    const entries = NodeFS.readdirSync(sessionsRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (!isSafeSingleSegment(entry.name)) continue;
      if (!projectKeys.includes(entry.name)) {
        projectKeys.push(entry.name);
      }
    }
  } catch {
    // Keep fast-path project keys if enumeration fails.
  }

  const deletedPaths: Array<string> = [];
  const inspectedDirs = new Set<string>();

  for (const projectKey of projectKeys) {
    if (!isSafeSingleSegment(projectKey)) continue;
    const projectDir = NodePath.resolve(sessionsRoot, projectKey);
    if (!isPathStrictlyInside(sessionsRoot, projectDir)) continue;
    let projectStat: NodeFS.Stats;
    try {
      projectStat = NodeFS.lstatSync(projectDir);
      if (projectStat.isSymbolicLink() || !projectStat.isDirectory()) continue;
      const realProjectDir = NodeFS.realpathSync(projectDir);
      if (!isPathStrictlyInside(realSessionsRoot, realProjectDir)) continue;
    } catch {
      continue;
    }

    for (const idSegment of idCandidates) {
      const sessionDir = NodePath.resolve(projectDir, idSegment);
      if (inspectedDirs.has(sessionDir)) continue;
      inspectedDirs.add(sessionDir);
      if (!isPathStrictlyInside(projectDir, sessionDir)) continue;

      let sessionStat: NodeFS.Stats;
      try {
        sessionStat = NodeFS.lstatSync(sessionDir);
        if (sessionStat.isSymbolicLink() || !sessionStat.isDirectory()) continue;
        const realSessionDir = NodeFS.realpathSync(sessionDir);
        if (!isPathStrictlyInside(realSessionsRoot, realSessionDir)) continue;
      } catch {
        continue;
      }

      // Guard: recognize standard session*.jsonl(.zstd) logs as well as alternate DSH jsonl/meta
      // session files, while refusing to delete unrelated non-session directories.
      const hasDshMarker = (() => {
        if (findBestSessionFileInDir(sessionDir) !== undefined) return true;
        try {
          const names = NodeFS.readdirSync(sessionDir);
          return names.some(
            (name) =>
              /\.jsonl(?:\.zstd?)?$/i.test(name) ||
              name === "session.json" ||
              name === "meta.json" ||
              name === "metadata.json",
          );
        } catch {
          return false;
        }
      })();
      if (!hasDshMarker) continue;

      try {
        NodeFS.rmSync(sessionDir, { recursive: true, force: true });
        deletedPaths.push(sessionDir);
      } catch {
        continue;
      }

      // Kernel-atomic rmdir removes the parent project directory only when completely empty.
      try {
        NodeFS.rmdirSync(projectDir);
      } catch {
        // Expected when sibling sessions still exist in the project directory.
      }
    }
  }

  if (deletedPaths.length > 0) {
    sessionFileCache.delete(`${sessionsRoot}\0${trimmedId}`);
    sessionFileCache.delete(`${NodePath.join(dshHome, "sessions")}\0${trimmedId}`);
  }

  return { deleted: deletedPaths.length > 0, deletedPaths };
}

/**
 * Asynchronous counterpart of `findDshSessionFile`, returning both the matched path and its `Stats`
 * to avoid redundant `stat` syscalls on hot paths.
 */
async function findDshSessionFileAsync(
  dshHome: string,
  sessionId: string,
  cwd?: string,
): Promise<BestSessionFileMatch | undefined> {
  const trimmedId = sessionId.trim();
  if (trimmedId.length === 0) return undefined;

  const sessionsRoot = NodePath.join(dshHome, "sessions");
  const cacheKey = `${sessionsRoot}\0${trimmedId}`;
  const cached = sessionFileCache.get(cacheKey);
  if (cached !== undefined) {
    try {
      const stat = await NodeFSP.stat(cached);
      if (stat.isFile()) {
        return { filePath: cached, stat };
      }
    } catch {
      sessionFileCache.delete(cacheKey);
    }
  }

  const encodedId = encodeDshSegment(trimmedId);
  const idCandidates = encodedId === trimmedId ? [encodedId] : [encodedId, trimmedId];

  const fastProjectKeys: Array<string> = [];
  if (cwd && cwd.trim().length > 0) {
    fastProjectKeys.push(encodeDshProjectKey(cwd.trim()));
    const resolvedCwd = NodePath.resolve(cwd.trim());
    const resolvedKey = encodeDshProjectKey(resolvedCwd);
    if (!fastProjectKeys.includes(resolvedKey)) {
      fastProjectKeys.push(resolvedKey);
    }
  }
  fastProjectKeys.push("_no-cwd");

  for (const projectKey of fastProjectKeys) {
    for (const idSegment of idCandidates) {
      const found = await findBestSessionFileInDirAsync(
        NodePath.join(sessionsRoot, projectKey, idSegment),
      );
      if (found !== undefined) {
        cacheSessionFile(cacheKey, found.filePath);
        return found;
      }
    }
  }

  let projectDirs: ReadonlyArray<string>;
  try {
    projectDirs = await NodeFSP.readdir(sessionsRoot);
  } catch {
    return undefined;
  }
  const checkedFast = new Set(fastProjectKeys);
  for (const projectKey of projectDirs) {
    if (checkedFast.has(projectKey)) continue;
    for (const idSegment of idCandidates) {
      const found = await findBestSessionFileInDirAsync(
        NodePath.join(sessionsRoot, projectKey, idSegment),
      );
      if (found !== undefined) {
        cacheSessionFile(cacheKey, found.filePath);
        return found;
      }
    }
  }

  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asNonNegInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

/**
 * Formats DSH model attribution into a human-friendly model string (never a raw ACP tuple
 * string like `["magpie","group/deepseek"]`).
 */
export function formatDshModelId(source: unknown, fallbackSelection?: unknown): string | undefined {
  const extract = (raw: unknown): string | undefined => {
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed.length === 0) return undefined;
      if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
        try {
          const parsed = JSON.parse(trimmed) as unknown;
          if (
            Array.isArray(parsed) &&
            typeof parsed[1] === "string" &&
            parsed[1].trim().length > 0
          ) {
            return parsed[1].trim();
          }
        } catch {
          // fall through
        }
      }
      return trimmed;
    }
    const rec = asRecord(raw);
    if (rec === undefined) return undefined;
    const directModel = extract(rec.model);
    if (directModel !== undefined) return directModel;
    const replay = asRecord(asRecord(rec.replayState)?.response);
    return extract(replay?.model);
  };

  return extract(source) ?? extract(fallbackSelection);
}

/**
 * Extracts explicit upstream reasoning tokens (`<= outputTokens`), checking both direct fields
 * (`reasoningTokens` / `reasoning_tokens` / `thinkingTokens` / `thinking_tokens`) and nested
 * details (`completionTokensDetails` / `outputTokensDetails`). Never fabricates reasoning tokens
 * via uncalibrated UTF-16 character ratios when the provider did not report them.
 */
export function extractDshExplicitReasoningTokens(
  outputTokens: number,
  usage: Record<string, unknown> | undefined,
): number {
  const clampedOutput = Math.max(0, Math.trunc(outputTokens));
  if (clampedOutput === 0 || usage === undefined) return 0;

  const candidates: Array<unknown> = [
    usage.reasoningTokens,
    usage.reasoning_tokens,
    usage.thinkingTokens,
    usage.thinking_tokens,
  ];
  for (const detailsKey of [
    "completionTokensDetails",
    "completion_tokens_details",
    "outputTokensDetails",
    "output_tokens_details",
  ] as const) {
    const details = asRecord(usage[detailsKey]);
    if (details !== undefined) {
      candidates.push(
        details.reasoningTokens,
        details.reasoning_tokens,
        details.thinkingTokens,
        details.thinking_tokens,
      );
    }
  }
  for (const candidate of candidates) {
    const explicit = asFiniteNumber(candidate);
    if (explicit !== undefined && explicit >= 0) {
      return Math.min(clampedOutput, Math.trunc(explicit));
    }
  }
  return 0;
}

/**
 * Legacy helper retained for call-site compatibility: strictly honors explicit upstream
 * reasoning tokens and returns `0` when omitted (zero character-ratio fabrication).
 */
export function estimateDshReasoningTokens(
  outputTokens: number,
  explicitReasoningTokens: unknown,
  _contentBlocks?: unknown,
): number {
  const clampedOutput = Math.max(0, Math.trunc(outputTokens));
  const explicit = asFiniteNumber(explicitReasoningTokens);
  if (explicit !== undefined && explicit >= 0) {
    return Math.min(clampedOutput, Math.trunc(explicit));
  }
  return 0;
}

interface DshStreamTiming {
  readonly firstTokenTime: number | undefined;
  readonly lastTokenTime: number | undefined;
  readonly hasTerminalFrame: boolean;
}

function isPlausibleDecodeWindow(outputTokens: number, decodeMs: number): boolean {
  if (!Number.isFinite(outputTokens) || outputTokens <= 0) return false;
  if (!Number.isFinite(decodeMs) || decodeMs < MIN_STEP_DECODE_MS) return false;
  const tps = outputTokens / (decodeMs / 1_000);
  return Number.isFinite(tps) && tps > 0 && tps <= MAX_PLAUSIBLE_DECODE_TPS;
}

function runMemberTimeBounds(
  time0: number,
  dt: ReadonlyArray<unknown>,
  fragments: ReadonlyArray<unknown>,
): { readonly firstTime: number; readonly lastTime: number } | undefined {
  let time = time0;
  let firstTime: number | undefined;
  let lastTime: number | undefined;
  for (let index = 0; index < fragments.length; index += 1) {
    if (index > 0) {
      const gap = asFiniteNumber(dt[index - 1]);
      if (gap !== undefined && gap > 0) time += gap;
    }
    const fragment = fragments[index];
    if (typeof fragment === "string" && fragment !== "") {
      if (firstTime === undefined || time < firstTime) firstTime = time;
      if (lastTime === undefined || time > lastTime) lastTime = time;
    }
  }
  return firstTime !== undefined && lastTime !== undefined ? { firstTime, lastTime } : undefined;
}

/**
 * Analyzes a DSH compact `data.stream` array across all reasoning, text, and tool-call
 * chunks to extract both first/last non-empty token delta timestamps and whether terminal
 * stream frames (`block-end` / `usage` / `finish`) are present.
 */
function analyzeDshStreamTiming(stream: unknown): DshStreamTiming {
  if (!Array.isArray(stream)) {
    return { firstTokenTime: undefined, lastTokenTime: undefined, hasTerminalFrame: false };
  }

  let firstTokenTime: number | undefined;
  let lastTokenTime: number | undefined;
  let hasTerminalFrame = false;

  const recordTokenTime = (time: number): void => {
    if (firstTokenTime === undefined || time < firstTokenTime) firstTokenTime = time;
    if (lastTokenTime === undefined || time > lastTokenTime) lastTokenTime = time;
  };

  for (const rawRecord of stream) {
    const record = asRecord(rawRecord);
    if (record === undefined) continue;
    const type = record.type;
    if (type === "chunk") {
      const time = asFiniteNumber(record.time);
      const chunk = asRecord(record.chunk);
      if (chunk === undefined) continue;
      const chunkType = chunk.type;
      if (chunkType === "block-end" || chunkType === "usage" || chunkType === "finish") {
        hasTerminalFrame = true;
        continue;
      }
      if (time === undefined) continue;
      if (
        (chunkType === "text-delta" && typeof chunk.text === "string" && chunk.text !== "") ||
        (chunkType === "reasoning-delta" &&
          ((typeof chunk.text === "string" && chunk.text !== "") ||
            (typeof chunk.reasoning === "string" && chunk.reasoning !== "")))
      ) {
        recordTokenTime(time);
      } else if (
        chunkType === "tool-call-delta" &&
        ((typeof chunk.argumentsDelta === "string" && chunk.argumentsDelta !== "") ||
          (typeof chunk.name === "string" && chunk.name.length > 0))
      ) {
        recordTokenTime(time);
      }
    } else if (type === "text-chunks" || type === "reasoning-chunks") {
      const time0 = asFiniteNumber(record.time0);
      if (time0 === undefined) continue;
      const dt = Array.isArray(record.dt) ? record.dt : [];
      const texts = Array.isArray(record.texts) ? record.texts : [];
      const bounds = runMemberTimeBounds(time0, dt, texts);
      if (bounds !== undefined) {
        recordTokenTime(bounds.firstTime);
        recordTokenTime(bounds.lastTime);
      }
    } else if (type === "tool-call-chunks") {
      const time0 = asFiniteNumber(record.time0);
      if (time0 === undefined) continue;
      if (typeof record.name === "string" && record.name.length > 0) {
        recordTokenTime(time0);
      }
      const dt = Array.isArray(record.dt) ? record.dt : [];
      const args = Array.isArray(record.args) ? record.args : [];
      const bounds = runMemberTimeBounds(time0, dt, args);
      if (bounds !== undefined) {
        recordTokenTime(bounds.firstTime);
        recordTokenTime(bounds.lastTime);
      }
    }
  }

  return { firstTokenTime, lastTokenTime, hasTerminalFrame };
}

/**
 * Extracts the timestamp (ms) of the first non-empty output token delta from a DSH
 * compact `data.stream` array, matching `@deepseek-ai/dsh-llm#assistantStreamFirstTokenTime`.
 */
export function extractDshStreamFirstTokenTime(stream: unknown): number | undefined {
  return analyzeDshStreamTiming(stream).firstTokenTime;
}

interface ParsedDshAssistantStep {
  readonly seq: number;
  readonly timestampMs: number;
  readonly model: string | undefined;
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly ttftMs: number | undefined;
  readonly decodeMs: number | undefined;
  readonly modelDurationMs: number | undefined;
  readonly isBufferedTokenBurst: boolean;
}

export interface DshContextInjectionEvent extends TrackedContextInjectionPayload {
  readonly seq: number;
  readonly timestampMs?: number | undefined;
  readonly nativeId: string;
}

export interface DshRetryDiagnosticEvent {
  readonly seq: number;
  readonly attempt?: number;
  readonly maxAttempts?: number;
  readonly delayMs?: number;
  readonly code?: string;
  readonly reason?: string;
  readonly message: string;
}

export interface DshTurnEndRecord {
  readonly seq: number;
  readonly status?: string;
  readonly reason?: string;
  readonly errorMessage?: string;
  readonly timestampMs?: number;
}

interface DshSurfacePressureSnapshot {
  readonly contextWindow?: number;
  readonly pressureTokens?: number;
  readonly projectedTokens?: number;
  readonly lastCompactionSeq?: number;
}

interface ParsedDshSessionLog {
  readonly sessionId: string | undefined;
  readonly parentSessionId: string | undefined;
  readonly rootSessionId: string | undefined;
  readonly delegationDepth: number;
  readonly maxSeq: number;
  readonly steps: ReadonlyArray<ParsedDshAssistantStep>;
  readonly contextInjections: ReadonlyArray<DshContextInjectionEvent>;
  readonly turnEndSeqs: ReadonlyArray<number>;
  readonly turnEnds: ReadonlyArray<DshTurnEndRecord>;
  readonly retryEvents: ReadonlyArray<DshRetryDiagnosticEvent>;
  readonly subagentCallSeqs: ReadonlyArray<number>;
  readonly referencedChildSessions: ReadonlyArray<{
    readonly seq: number;
    readonly sessionId: string;
  }>;
  readonly surfacePressure: DshSurfacePressureSnapshot;
}

const DSH_MAX_SKILL_CATALOG_ENTRIES = 200;
const DSH_PRISMUX_WRAPPER_TAG_RE =
  /<(prismux_instructions|runtime_info|task_progress)>[\s\S]*?<\/\1>/gi;

function parseDshMcpToolServer(
  toolName: string,
): { readonly server: string; readonly tool: string } | null {
  const trimmed = toolName.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("mcp__")) {
    const rest = trimmed.slice("mcp__".length);
    const sepIdx = rest.indexOf("__");
    if (sepIdx > 0) {
      return {
        server: rest.slice(0, sepIdx),
        tool: rest.slice(sepIdx + 2) || trimmed,
      };
    }
    return { server: rest || "mcp", tool: trimmed };
  }
  if (trimmed.startsWith("prismux_")) {
    return { server: "prismux", tool: trimmed };
  }
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0 && colonIdx < trimmed.length - 1 && !trimmed.includes(" ")) {
    const prefix = trimmed.slice(0, colonIdx);
    if (
      /^[a-z0-9._-]+$/i.test(prefix) &&
      !["http", "https", "file"].includes(prefix.toLowerCase())
    ) {
      return { server: prefix, tool: trimmed.slice(colonIdx + 1) };
    }
  }
  return null;
}

function parseDshSystemMessageInjection(
  rec: Record<string, unknown>,
  index: number,
): DshContextInjectionEvent | undefined {
  const data = asRecord(rec.data);
  if (data === undefined) return undefined;
  const content = extractDshMessageContentText(data);
  if (content === null || content.length === 0) return undefined;
  const seq = asFiniteNumber(rec.seq) ?? index;
  const timestampMs = asFiniteNumber(rec.time);
  const digest = sha256Hex(content);
  return {
    seq,
    ...(timestampMs === undefined ? {} : { timestampMs }),
    nativeId: `dsh-ctx:${seq}:system-prompt`,
    sourceKey: "system-prompt",
    sourceKind: "system-prompt",
    form: "instructions",
    label: "system-prompt",
    sourcePath: null,
    statusLabel: "已载入",
    digest,
    baseline: true,
    supersedesPrevious: true,
    content,
    estimatedTokens: estimateContextTextTokens(content),
  };
}

function extractDshPrismuxWrapperInjection(
  rec: Record<string, unknown>,
  index: number,
): DshContextInjectionEvent | undefined {
  const data = asRecord(rec.data);
  if (data === undefined) return undefined;
  const content = extractDshMessageContentText(data);
  if (content === null || content.length === 0) return undefined;
  const matches = content.match(DSH_PRISMUX_WRAPPER_TAG_RE);
  if (!matches || matches.length === 0) return undefined;
  const combined = matches
    .map((block) => block.trim())
    .filter(Boolean)
    .join("\n\n");
  if (combined.length === 0) return undefined;
  const seq = asFiniteNumber(rec.seq) ?? index;
  const timestampMs = asFiniteNumber(rec.time);
  const messageId = asTrimmedString(data.id);
  const digest = sha256Hex(combined);
  return {
    seq,
    ...(timestampMs === undefined ? {} : { timestampMs }),
    nativeId: `dsh-ctx:${messageId ?? seq}:prismux-instructions`,
    sourceKey: "prismux-instructions",
    sourceKind: "prismux-instructions",
    form: "instructions",
    label: "prismux-instructions",
    sourcePath: null,
    statusLabel: "已载入",
    digest,
    baseline: true,
    supersedesPrevious: true,
    content: combined,
    estimatedTokens: estimateContextTextTokens(combined),
  };
}

function parseDshRequestHeaderToolInjections(
  rec: Record<string, unknown>,
  index: number,
): ReadonlyArray<DshContextInjectionEvent> {
  const data = asRecord(rec.data);
  const header = asRecord(data?.header);
  const rawTools = header?.tools;
  if (!Array.isArray(rawTools) || rawTools.length === 0) return [];

  const seq = asFiniteNumber(rec.seq) ?? index;
  const timestampMs = asFiniteNumber(rec.time);
  const mcpRawTools: Array<unknown> = [];
  const mcpByServer = new Map<
    string,
    { readonly names: Array<string>; readonly rawTools: Array<unknown> }
  >();
  const builtinRawTools: Array<unknown> = [];
  const builtinNames: Array<string> = [];

  for (const rawTool of rawTools) {
    const toolObj = asRecord(rawTool);
    const toolName = asTrimmedString(toolObj?.name) ?? asTrimmedString(rawTool);
    if (toolName === undefined) continue;
    const mcpInfo = parseDshMcpToolServer(toolName);
    if (mcpInfo !== null) {
      mcpRawTools.push(rawTool);
      const bucket = mcpByServer.get(mcpInfo.server) ?? { names: [], rawTools: [] };
      bucket.names.push(mcpInfo.tool);
      bucket.rawTools.push(rawTool);
      mcpByServer.set(mcpInfo.server, bucket);
    } else {
      builtinRawTools.push(rawTool);
      builtinNames.push(toolName);
    }
  }

  const emitted: Array<DshContextInjectionEvent> = [];
  if (mcpRawTools.length > 0) {
    const entries: Array<OrchestrationV2ContextInjectionCatalogEntry> = [...mcpByServer.entries()]
      .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([server, bucket]) => {
        const sorted = [...new Set(bucket.names)].toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        const serverTokens = estimateContextTextTokens(JSON.stringify(bucket.rawTools));
        return {
          name: server,
          description: `${sorted.length} tools: ${sorted.slice(0, 24).join(", ")}`,
          estimatedTokens: serverTokens,
        };
      });
    const estimatedTokens = estimateContextTextTokens(JSON.stringify(mcpRawTools));
    const digest = sha256Hex(JSON.stringify(["mcp-tools", entries, estimatedTokens]));
    emitted.push({
      seq,
      ...(timestampMs === undefined ? {} : { timestampMs }),
      nativeId: `dsh-ctx:${seq}:mcp-tools`,
      sourceKey: "mcp-tools",
      sourceKind: "mcp",
      form: "catalog",
      label: "mcp-tools",
      sourcePath: null,
      statusLabel: "已载入",
      digest,
      baseline: true,
      supersedesPrevious: true,
      entries,
      content: null,
      estimatedTokens,
    });
  }

  if (builtinRawTools.length > 0) {
    const sortedNames = [...new Set(builtinNames)]
      .toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .slice(0, DSH_MAX_SKILL_CATALOG_ENTRIES);
    const entries: Array<OrchestrationV2ContextInjectionCatalogEntry> = sortedNames.map((name) => ({
      name,
      description: "",
    }));
    const estimatedTokens = estimateContextTextTokens(JSON.stringify(builtinRawTools));
    const digest = sha256Hex(JSON.stringify(["tool-definitions", sortedNames, estimatedTokens]));
    emitted.push({
      seq,
      ...(timestampMs === undefined ? {} : { timestampMs }),
      nativeId: `dsh-ctx:${seq}:tool-definitions`,
      sourceKey: "tool-definitions",
      sourceKind: "tool-definitions",
      form: "catalog",
      label: `tool-definitions (${sortedNames.length})`,
      sourcePath: null,
      statusLabel: "已载入",
      digest,
      baseline: true,
      supersedesPrevious: true,
      entries,
      content: null,
      estimatedTokens,
    });
  }

  return emitted;
}

function sha256Hex(value: string): string {
  return NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function asTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function extractDshMessageContentText(data: Record<string, unknown>): string | null {
  const rawContent = data.content ?? asRecord(data.message)?.content;
  if (typeof rawContent === "string") {
    const trimmed = rawContent.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (!Array.isArray(rawContent)) return null;
  const chunks: Array<string> = [];
  for (const block of rawContent) {
    if (typeof block === "string") {
      const trimmed = block.trim();
      if (trimmed.length > 0) chunks.push(trimmed);
      continue;
    }
    const rec = asRecord(block);
    if (rec === undefined) continue;
    if (typeof rec.text === "string" && rec.text.trim().length > 0) {
      chunks.push(rec.text.trim());
    }
  }
  return chunks.length > 0 ? chunks.join("\n\n") : null;
}

function formatDshInstructionLabel(
  files: ReadonlyArray<OrchestrationV2ContextInjectionFileChange>,
): string {
  if (files.length === 0) return "agent-instructions";
  if (files.length === 1) return files[0]!.path;
  if (files.length === 2) return `${files[0]!.path}, ${files[1]!.path}`;
  return `${files[0]!.path} +${files.length - 1}`;
}

function parseDshContextInjectionRecord(
  rec: Record<string, unknown>,
  index: number,
): DshContextInjectionEvent | undefined {
  const data = asRecord(rec.data);
  if (data === undefined) return undefined;
  const source = asRecord(data.source);
  if (source === undefined) return undefined;

  const rawKind = asTrimmedString(source.kind);
  if (rawKind === undefined || rawKind === "user" || rawKind === "tool-jobs") {
    return undefined;
  }

  const rawForm = asTrimmedString(source.form);
  let sourceKind: OrchestrationV2ContextInjectionSourceKind;
  if (
    rawKind === "agent-instructions" ||
    rawKind === "runtime-context" ||
    rawKind === "skill-catalog" ||
    rawKind === "time-context" ||
    rawKind === "prismux-instructions"
  ) {
    sourceKind = rawKind;
  } else if (rawForm === "instructions" || rawForm === "catalog" || rawForm === "snapshot") {
    sourceKind = "other";
  } else {
    return undefined;
  }

  const seq = asFiniteNumber(rec.seq) ?? index;
  const timestampMs = asFiniteNumber(rec.time);
  const messageId = asTrimmedString(data.id);
  const nativeId = `dsh-ctx:${messageId ?? seq}:${sourceKind}`;
  const content = extractDshMessageContentText(data);
  const baseline = source.baseline === true ? true : undefined;
  const explicitSupersedes = source.supersedesPrevious === true ? true : undefined;

  if (sourceKind === "agent-instructions") {
    const rawChanges = Array.isArray(source.changes) ? source.changes : [];
    const files: Array<OrchestrationV2ContextInjectionFileChange> = [];
    for (const rawChange of rawChanges) {
      const change = asRecord(rawChange);
      if (change === undefined) continue;
      const action = change.action;
      const path = asTrimmedString(change.path);
      if (path === undefined || (action !== "set" && action !== "replace" && action !== "remove")) {
        continue;
      }
      const scope = asTrimmedString(change.scope);
      const digest = asTrimmedString(change.digest);
      files.push({
        action,
        path,
        ...(scope === undefined ? {} : { scope }),
        ...(digest === undefined ? {} : { digest }),
      });
    }
    const hasReplace = files.some((file) => file.action === "replace");
    const allRemoved = files.length > 0 && files.every((file) => file.action === "remove");
    const supersedesPrevious = explicitSupersedes ?? (!baseline && hasReplace ? true : undefined);
    const statusLabel = allRemoved
      ? "已移除"
      : supersedesPrevious || hasReplace
        ? "已更新"
        : "已载入";
    const digest = sha256Hex(
      JSON.stringify([
        files.map((file) => [file.action, file.path, file.digest ?? ""]),
        content ?? "",
      ]),
    );
    return {
      seq,
      ...(timestampMs === undefined ? {} : { timestampMs }),
      nativeId,
      sourceKey: sourceKind,
      sourceKind,
      form: "instructions",
      label: formatDshInstructionLabel(files),
      sourcePath: files[0]?.path ?? null,
      statusLabel,
      digest,
      ...(baseline === undefined ? {} : { baseline }),
      ...(supersedesPrevious === undefined ? {} : { supersedesPrevious }),
      ...(files.length > 0 ? { files } : {}),
      content,
    };
  }

  if (sourceKind === "skill-catalog") {
    const rawEntries = Array.isArray(source.entries) ? source.entries : [];
    const parsedEntries: Array<OrchestrationV2ContextInjectionCatalogEntry> = [];
    for (const rawEntry of rawEntries) {
      const entry = asRecord(rawEntry);
      if (entry === undefined) continue;
      const name = asTrimmedString(entry.name);
      if (name === undefined) continue;
      parsedEntries.push({
        name,
        description: typeof entry.description === "string" ? entry.description.trim() : "",
      });
    }
    const entries: ReadonlyArray<OrchestrationV2ContextInjectionCatalogEntry> =
      mergeContextInjectionSkills(parsedEntries)
        .slice(0, DSH_MAX_SKILL_CATALOG_ENTRIES)
        .map((entry) => ({
          name: entry.name,
          description: entry.description ?? "",
        }));
    const digest =
      entries.length > 0 ? sha256Hex(JSON.stringify(entries)) : sha256Hex(content ?? "");
    return {
      seq,
      ...(timestampMs === undefined ? {} : { timestampMs }),
      nativeId,
      sourceKey: sourceKind,
      sourceKind,
      form: "catalog",
      label: "skill-catalog",
      sourcePath: null,
      statusLabel: explicitSupersedes ? "已更新" : "已载入",
      digest,
      ...(baseline === undefined ? {} : { baseline }),
      ...(explicitSupersedes === undefined ? {} : { supersedesPrevious: explicitSupersedes }),
      ...(entries.length > 0 ? { entries } : {}),
      content,
    };
  }

  const form: OrchestrationV2ContextInjectionForm =
    rawForm === "instructions" ||
    rawForm === "catalog" ||
    rawForm === "snapshot" ||
    rawForm === "notice"
      ? rawForm
      : "snapshot";
  const rawSections = Array.isArray(source.sections) ? source.sections : [];
  const sections: Array<OrchestrationV2ContextInjectionSection> = [];
  for (const rawSection of rawSections) {
    const section = asRecord(rawSection);
    if (section === undefined) continue;
    const name = asTrimmedString(section.name);
    if (name === undefined || typeof section.text !== "string") continue;
    sections.push({ name, text: section.text });
  }
  const digest = sha256Hex(JSON.stringify([sourceKind, sections, content ?? ""]));
  return {
    seq,
    ...(timestampMs === undefined ? {} : { timestampMs }),
    nativeId,
    sourceKey: sourceKind,
    sourceKind,
    form,
    label: sourceKind === "other" ? rawKind : sourceKind,
    sourcePath: null,
    statusLabel: explicitSupersedes ? "已更新" : "已载入",
    digest,
    ...(baseline === undefined ? {} : { baseline }),
    ...(explicitSupersedes === undefined ? {} : { supersedesPrevious: explicitSupersedes }),
    ...(sections.length > 0 ? { sections } : {}),
    content,
  };
}

function isDshSubagentToolName(name: unknown): boolean {
  if (typeof name !== "string") return false;
  const normalized = name.trim().toLowerCase();
  return normalized === "subagent" || normalized === "subagent_fork";
}

function extractReferencedChildSessionId(
  record: Record<string, unknown> | undefined,
  ownSessionId: string | undefined,
): string | undefined {
  if (record === undefined) return undefined;
  const containers: Array<Record<string, unknown>> = [record];
  for (const nestedKey of ["result", "output", "metadata", "meta", "payload", "data"] as const) {
    const nested = asRecord(record[nestedKey]);
    if (nested !== undefined) containers.push(nested);
  }
  for (const container of containers) {
    for (const key of [
      "childSessionId",
      "child_session_id",
      "subagentSessionId",
      "subagent_session_id",
      "forkedSessionId",
      "forked_session_id",
      "sessionId",
      "session_id",
    ] as const) {
      const candidate = asTrimmedString(container[key]);
      if (candidate !== undefined && candidate !== ownSessionId) {
        return candidate;
      }
    }
  }
  return undefined;
}

function parseDshSessionRecords(
  records: ReadonlyArray<Record<string, unknown>>,
  options?: { readonly skipSeededPrefix?: boolean },
): ParsedDshSessionLog {
  let sessionId: string | undefined;
  let parentSessionId: string | undefined;
  let rootSessionId: string | undefined;
  let delegationDepth = 0;
  let isSeeded = false;
  let lastEndSeedIndex = -1;

  for (let index = 0; index < records.length; index += 1) {
    const rec = records[index]!;
    if (rec.type === "session") {
      if (typeof rec.id === "string" && rec.id.trim().length > 0) {
        sessionId = rec.id.trim();
      }
      parentSessionId ??=
        asTrimmedString(rec.parentSessionId) ??
        asTrimmedString(rec.parent_session_id) ??
        asTrimmedString(rec.parentId) ??
        asTrimmedString(rec.forkedFromSessionId) ??
        asTrimmedString(rec.sourceSessionId);
      rootSessionId ??= asTrimmedString(rec.rootSessionId) ?? asTrimmedString(rec.root_session_id);
      delegationDepth = Math.max(delegationDepth, asNonNegInt(rec.delegationDepth));
      if (rec.isSeeded === true) {
        isSeeded = true;
      }
    } else if (rec.type === "session/end-seed") {
      lastEndSeedIndex = index;
    }
  }

  let maxSeq = 0;
  let currentModel: string | undefined;
  let openStep: {
    readonly turn: number | undefined;
    readonly step: number | undefined;
    readonly startTime: number;
    firstTokenTime: number | undefined;
  } | null = null;
  const steps: Array<ParsedDshAssistantStep> = [];
  const contextInjections: Array<DshContextInjectionEvent> = [];
  const turnEndSeqs: Array<number> = [];
  const turnEnds: Array<DshTurnEndRecord> = [];
  const retryEvents: Array<DshRetryDiagnosticEvent> = [];
  const subagentCallSeqs: Array<number> = [];
  const referencedChildSessions: Array<{ readonly seq: number; readonly sessionId: string }> = [];

  // DSH Magpie (`@deepseek-ai/dsh-token-meter`) real-time retained-surface & pressure state.
  let surfaceContextWindow: number | undefined;
  let surfaceTokens = 0;
  let pressureTokens: number | undefined;
  let surfaceDeltaSinceSample = 0;
  let lastCompactionSeq: number | undefined;
  let survivingSystems: Array<{ readonly seq: number; readonly tokens: number }> = [];
  let pendingClaim:
    | {
        readonly start: number;
        readonly end: number;
        readonly tokens: number;
        readonly systemSeqs: ReadonlySet<number>;
      }
    | undefined;

  const estimateSurfaceRecordTokens = (rec: Record<string, unknown>): number => {
    const recData = asRecord(rec.data);
    if (recData === undefined) return 0;
    const text = extractDshMessageContentText(recData);
    if (text !== null && text.length > 0) {
      return estimateContextTextTokens(text);
    }
    const output = recData.output ?? recData.result;
    if (typeof output === "string" && output.length > 0) {
      return estimateContextTextTokens(output);
    }
    return 0;
  };

  const applySurfaceEvent = (
    rec: Record<string, unknown>,
    effectiveSeq: number,
    isSystem: boolean,
  ): void => {
    const rawOp = rec.surfaceOp;
    if (rawOp === undefined) return;
    const tokens = estimateSurfaceRecordTokens(rec);
    const claim = pendingClaim;
    pendingClaim = undefined;
    if (rawOp === "append") {
      if (isSystem) {
        survivingSystems = [...survivingSystems, { seq: effectiveSeq, tokens }];
      }
      surfaceTokens = Math.max(0, surfaceTokens + tokens);
      if (pressureTokens !== undefined) {
        surfaceDeltaSinceSample += tokens;
      }
      return;
    }
    const opRec = asRecord(rawOp);
    const startSeq = asFiniteNumber(opRec?.startSeq);
    const endSeq = asFiniteNumber(opRec?.endSeq);
    if (startSeq === undefined || endSeq === undefined) return;
    if (claim !== undefined && claim.start === startSeq && claim.end === endSeq) {
      const signedDelta = tokens - claim.tokens;
      survivingSystems = survivingSystems.filter((sys) => !claim.systemSeqs.has(sys.seq));
      surfaceTokens = Math.max(0, surfaceTokens + signedDelta);
      if (pressureTokens !== undefined) {
        surfaceDeltaSinceSample += signedDelta;
      }
      return;
    }
    if (startSeq === endSeq) {
      const idx = survivingSystems.findIndex((sys) => sys.seq === startSeq);
      if (idx >= 0) {
        const prev = survivingSystems[idx]!;
        const signedDelta = tokens - prev.tokens;
        survivingSystems = isSystem
          ? survivingSystems.map((sys, i) => (i === idx ? { seq: effectiveSeq, tokens } : sys))
          : survivingSystems.filter((_, i) => i !== idx);
        surfaceTokens = Math.max(0, surfaceTokens + signedDelta);
        if (pressureTokens !== undefined) {
          surfaceDeltaSinceSample += signedDelta;
        }
      }
    }
  };

  const extractDshErrorText = (
    container: Record<string, unknown> | undefined,
  ): { readonly code?: string; readonly message?: string } => {
    if (container === undefined) return {};
    const errObj = asRecord(container.error) ?? asRecord(container.cause);
    const code =
      asTrimmedString(errObj?.code) ??
      asTrimmedString(container.errorCode) ??
      asTrimmedString(container.code) ??
      asTrimmedString(container.reason);
    const rawMsg =
      asTrimmedString(errObj?.message) ??
      (typeof container.error === "string" ? container.error.trim() || undefined : undefined) ??
      asTrimmedString(container.message) ??
      asTrimmedString(container.detail) ??
      asTrimmedString(container.reason);
    return {
      ...(code === undefined ? {} : { code }),
      ...(rawMsg === undefined ? {} : { message: rawMsg }),
    };
  };

  const formatDshRetryMessage = (input: {
    readonly attempt?: number;
    readonly maxAttempts?: number;
    readonly code?: string;
    readonly reason?: string;
    readonly delayMs?: number;
  }): string => {
    const attemptPart =
      input.attempt !== undefined && input.maxAttempts !== undefined
        ? `第 ${input.attempt}/${input.maxAttempts} 次重试`
        : input.attempt !== undefined
          ? `第 ${input.attempt} 次重试`
          : "重试";
    const rawReason = input.code ?? input.reason;
    const isTimeout = rawReason !== undefined && /timeout|timed?\s*out/iu.test(rawReason);
    const prefix = isTimeout ? "DSH 模型请求超时" : "DSH 模型请求异常";
    const reasonSuffix = rawReason ? `（${rawReason.slice(0, 80)}）` : "";
    const delaySuffix =
      input.delayMs !== undefined && input.delayMs > 0
        ? `，等待 ${Math.max(1, Math.round(input.delayMs / 1000))}s`
        : "";
    return `${prefix}，正在${attemptPart}${reasonSuffix}${delaySuffix}…`;
  };

  for (let index = 0; index < records.length; index += 1) {
    const rec = records[index]!;
    const seq = asFiniteNumber(rec.seq);
    if (seq !== undefined && seq > maxSeq) {
      maxSeq = seq;
    }
    const type = rec.type;
    const data = asRecord(rec.data);
    const time = asFiniteNumber(rec.time);
    const effectiveSeq = seq ?? index;

    if (type === "request/context" && data !== undefined) {
      const cw = asNonNegInt(data.contextWindow);
      if (cw > 0) {
        surfaceContextWindow = cw;
      }
      continue;
    }

    if ((type === "compaction/summary" || type === "compaction/prune") && data !== undefined) {
      const shadowedRange = asRecord(data.shadowedRange);
      const start = asFiniteNumber(shadowedRange?.start);
      const end = asFiniteNumber(shadowedRange?.end);
      const shadowedTokens = asNonNegInt(data.shadowedTokenCount);
      const rawShadowedSeqs = Array.isArray(data.shadowedSeqs) ? data.shadowedSeqs : [];
      const shadowedSet = new Set<number>();
      for (const s of rawShadowedSeqs) {
        const n = asFiniteNumber(s);
        if (n !== undefined) shadowedSet.add(n);
      }
      if (start !== undefined && end !== undefined) {
        pendingClaim = {
          start,
          end,
          tokens: shadowedTokens,
          systemSeqs: shadowedSet,
        };
      }
      if (type === "compaction/summary") {
        lastCompactionSeq = effectiveSeq;
      }
      continue;
    }

    if (
      (type === "tool/call" || type === "tool/result" || type === "subagent/spawn") &&
      data !== undefined
    ) {
      const toolName = data.name ?? data.toolName ?? data.tool_name;
      if (type === "subagent/spawn" || isDshSubagentToolName(toolName)) {
        subagentCallSeqs.push(effectiveSeq);
        const childId = extractReferencedChildSessionId(data, sessionId);
        if (childId !== undefined) {
          referencedChildSessions.push({ seq: effectiveSeq, sessionId: childId });
        }
      }
      if (type === "tool/result") {
        applySurfaceEvent(rec, effectiveSeq, false);
      }
    }

    if (type === "system/message") {
      applySurfaceEvent(rec, effectiveSeq, true);
      if (
        options?.skipSeededPrefix &&
        isSeeded &&
        lastEndSeedIndex !== -1 &&
        index <= lastEndSeedIndex
      ) {
        continue;
      }
      const parsedSystem = parseDshSystemMessageInjection(rec, index);
      if (parsedSystem !== undefined) {
        contextInjections.push(parsedSystem);
      }
      continue;
    }

    if (type === "request/header") {
      pendingClaim = undefined;
      if (
        options?.skipSeededPrefix &&
        isSeeded &&
        lastEndSeedIndex !== -1 &&
        index <= lastEndSeedIndex
      ) {
        continue;
      }
      const parsedToolDefs = parseDshRequestHeaderToolInjections(rec, index);
      for (const toolDef of parsedToolDefs) {
        contextInjections.push(toolDef);
      }
      continue;
    }

    if (type === "user/message") {
      applySurfaceEvent(rec, effectiveSeq, false);
      if (
        options?.skipSeededPrefix &&
        isSeeded &&
        lastEndSeedIndex !== -1 &&
        index <= lastEndSeedIndex
      ) {
        continue;
      }
      const parsedInjection = parseDshContextInjectionRecord(rec, index);
      if (parsedInjection !== undefined) {
        contextInjections.push(parsedInjection);
      } else {
        const wrapperInjection = extractDshPrismuxWrapperInjection(rec, index);
        if (wrapperInjection !== undefined) {
          contextInjections.push(wrapperInjection);
        }
      }
      continue;
    }

    if (type === "model/selection") {
      const selected = formatDshModelId(data);
      if (selected !== undefined) {
        currentModel = selected;
      }
      continue;
    }

    if (type === "step/start" && time !== undefined) {
      openStep = {
        turn: asFiniteNumber(data?.turn),
        step: asFiniteNumber(data?.step),
        startTime: time,
        firstTokenTime: undefined,
      };
      continue;
    }

    if ((type === "llm/retry" || type === "llm/retry-started") && data !== undefined) {
      const attempt = asFiniteNumber(data.attempt) ?? asFiniteNumber(data.retryAttempt);
      const maxAttempts =
        asFiniteNumber(data.maxAttempts) ??
        asFiniteNumber(data.maxRetries) ??
        asFiniteNumber(data.totalAttempts);
      const delayMs =
        asFiniteNumber(data.delayMs) ??
        asFiniteNumber(data.backoffMs) ??
        asFiniteNumber(data.retryAfterMs);
      const err = extractDshErrorText(data);
      retryEvents.push({
        seq: effectiveSeq,
        ...(attempt === undefined ? {} : { attempt: Math.max(1, Math.trunc(attempt)) }),
        ...(maxAttempts === undefined ? {} : { maxAttempts: Math.max(1, Math.trunc(maxAttempts)) }),
        ...(delayMs === undefined ? {} : { delayMs: Math.max(0, Math.trunc(delayMs)) }),
        ...(err.code === undefined ? {} : { code: err.code }),
        ...(err.message === undefined ? {} : { reason: err.message }),
        message: formatDshRetryMessage({
          ...(attempt === undefined ? {} : { attempt: Math.max(1, Math.trunc(attempt)) }),
          ...(maxAttempts === undefined
            ? {}
            : { maxAttempts: Math.max(1, Math.trunc(maxAttempts)) }),
          ...(delayMs === undefined ? {} : { delayMs: Math.max(0, Math.trunc(delayMs)) }),
          ...(err.code === undefined ? {} : { code: err.code }),
          ...(err.message === undefined ? {} : { reason: err.message }),
        }),
      });
      continue;
    }

    if (type === "assistant/attempt" && data !== undefined) {
      if (openStep !== null) {
        const attemptTurn = asFiniteNumber(data.turn);
        const attemptStep = asFiniteNumber(data.step);
        if (
          (openStep.turn === undefined || openStep.turn === attemptTurn) &&
          (openStep.step === undefined || openStep.step === attemptStep) &&
          openStep.firstTokenTime === undefined
        ) {
          openStep.firstTokenTime = extractDshStreamFirstTokenTime(data.stream);
        }
      }
      const attemptStatus = asTrimmedString(data.status)?.toLowerCase();
      const err = extractDshErrorText(data);
      if (
        attemptStatus === "error" ||
        attemptStatus === "failed" ||
        attemptStatus === "timeout" ||
        err.code !== undefined ||
        err.message !== undefined
      ) {
        const attempt = asFiniteNumber(data.attempt);
        const maxAttempts = asFiniteNumber(data.maxAttempts) ?? asFiniteNumber(data.maxRetries);
        retryEvents.push({
          seq: effectiveSeq,
          ...(attempt === undefined ? {} : { attempt: Math.max(1, Math.trunc(attempt)) }),
          ...(maxAttempts === undefined
            ? {}
            : { maxAttempts: Math.max(1, Math.trunc(maxAttempts)) }),
          ...(err.code === undefined ? {} : { code: err.code }),
          ...(err.message === undefined ? {} : { reason: err.message }),
          message: formatDshRetryMessage({
            ...(attempt === undefined ? {} : { attempt: Math.max(1, Math.trunc(attempt)) }),
            ...(maxAttempts === undefined
              ? {}
              : { maxAttempts: Math.max(1, Math.trunc(maxAttempts)) }),
            ...(err.code === undefined ? {} : { code: err.code }),
            ...(err.message === undefined ? {} : { reason: err.message }),
          }),
        });
      }
      continue;
    }

    if (type === "step/end") {
      openStep = null;
      continue;
    }

    if (type === "turn/end") {
      if (seq !== undefined) {
        turnEndSeqs.push(seq);
      }
      const status =
        asTrimmedString(data?.status)?.toLowerCase() ??
        asTrimmedString(data?.outcome)?.toLowerCase() ??
        asTrimmedString(data?.stopReason)?.toLowerCase();
      const err = extractDshErrorText(data);
      turnEnds.push({
        seq: effectiveSeq,
        ...(status === undefined ? {} : { status }),
        ...(err.code === undefined ? {} : { reason: err.code }),
        ...(err.message === undefined ? {} : { errorMessage: err.message }),
        ...(time === undefined ? {} : { timestampMs: time }),
      });
      openStep = null;
      continue;
    }

    if (type === "assistant/message" && data !== undefined) {
      const msgTurn = asFiniteNumber(data.turn);
      const msgStep = asFiniteNumber(data.step);
      const matchedStep =
        openStep !== null &&
        (openStep.turn === undefined || msgTurn === undefined || openStep.turn === msgTurn) &&
        (openStep.step === undefined || msgStep === undefined || openStep.step === msgStep)
          ? openStep
          : null;
      const messageStreamTiming = analyzeDshStreamTiming(data.stream);
      const ttftFirstTokenTime = matchedStep?.firstTokenTime ?? messageStreamTiming.firstTokenTime;
      // Measure committed output decode time from the committed assistant/message stream itself
      // rather than an earlier failed `assistant/attempt` before a retry backoff.
      const decodeFirstTokenTime =
        messageStreamTiming.firstTokenTime ?? matchedStep?.firstTokenTime;
      openStep = null;

      if (
        options?.skipSeededPrefix &&
        isSeeded &&
        lastEndSeedIndex !== -1 &&
        index <= lastEndSeedIndex
      ) {
        continue;
      }

      const usage = asRecord(data.usage);
      if (usage === undefined) {
        applySurfaceEvent(rec, effectiveSeq, false);
        continue;
      }

      const rawInputTokens = asNonNegInt(usage.inputTokens);
      const cachedInputTokens = asNonNegInt(usage.cacheReadTokens);
      const cacheCreationTokens = asNonNegInt(usage.cacheWriteTokens);
      const outputTokens = asNonNegInt(usage.outputTokens);
      const rawTotalTokens = asNonNegInt(usage.totalTokens);
      const cacheTotal = cachedInputTokens + cacheCreationTokens;
      let uncachedInputTokens = rawInputTokens;
      if (cacheTotal > 0 && rawTotalTokens > 0 && rawInputTokens >= cacheTotal) {
        const rawReasoning = asNonNegInt(usage.reasoningTokens);
        const inclusiveDiff = Math.min(
          Math.abs(rawTotalTokens - (rawInputTokens + outputTokens)),
          Math.abs(rawTotalTokens - (rawInputTokens + outputTokens + rawReasoning)),
        );
        const exclusiveDiff = Math.min(
          Math.abs(rawTotalTokens - (rawInputTokens + cacheTotal + outputTokens)),
          Math.abs(rawTotalTokens - (rawInputTokens + cacheTotal + outputTokens + rawReasoning)),
        );
        if (inclusiveDiff < exclusiveDiff) {
          uncachedInputTokens = rawInputTokens - cacheTotal;
        }
      }
      // Stamp prompt-side pressure BEFORE this assistant/message joins the retained surface
      // (matching `@deepseek-ai/dsh-token-meter` `contextPressureProjectionDefinition`).
      const stepPromptPressure = uncachedInputTokens + cachedInputTokens + cacheCreationTokens;
      if (stepPromptPressure > 0) {
        pressureTokens = stepPromptPressure;
        surfaceDeltaSinceSample = 0;
      }
      applySurfaceEvent(rec, effectiveSeq, false);
      if (uncachedInputTokens + cachedInputTokens + cacheCreationTokens + outputTokens === 0) {
        continue;
      }

      const message = asRecord(data.message);
      if (Array.isArray(message?.content)) {
        for (const block of message.content) {
          const blockRec = asRecord(block);
          if (
            blockRec !== undefined &&
            (blockRec.type === "tool_use" || blockRec.type === "tool-call") &&
            isDshSubagentToolName(blockRec.name)
          ) {
            subagentCallSeqs.push(effectiveSeq);
          }
        }
      }
      const reasoningTokens = extractDshExplicitReasoningTokens(outputTokens, usage);
      const model = formatDshModelId(message?.source, currentModel);

      const stepStartMs = matchedStep?.startTime;
      const endMs = time;
      const modelDurationMs =
        stepStartMs !== undefined && endMs !== undefined
          ? Math.max(0, Math.round(endMs - stepStartMs))
          : undefined;
      const rawTtftMs =
        stepStartMs !== undefined && ttftFirstTokenTime !== undefined
          ? Math.max(0, Math.round(ttftFirstTokenTime - stepStartMs))
          : undefined;
      const ttftMs =
        rawTtftMs === undefined
          ? undefined
          : modelDurationMs === undefined
            ? rawTtftMs
            : Math.min(rawTtftMs, modelDurationMs);
      const rawDecodeMs =
        decodeFirstTokenTime !== undefined && endMs !== undefined && outputTokens > 0
          ? Math.max(0, Math.round(endMs - decodeFirstTokenTime))
          : undefined;
      const clampedDecodeMs =
        rawDecodeMs === undefined
          ? undefined
          : modelDurationMs === undefined
            ? rawDecodeMs
            : Math.min(rawDecodeMs, modelDurationMs);
      const tokenSpanMs =
        messageStreamTiming.firstTokenTime !== undefined &&
        messageStreamTiming.lastTokenTime !== undefined
          ? Math.max(
              0,
              Math.round(messageStreamTiming.lastTokenTime - messageStreamTiming.firstTokenTime),
            )
          : undefined;
      const isBufferedTokenBurst =
        messageStreamTiming.hasTerminalFrame &&
        tokenSpanMs !== undefined &&
        (tokenSpanMs <= 0
          ? outputTokens > MAX_SINGLE_PACKET_OUTPUT_TOKENS
          : outputTokens / (tokenSpanMs / 1_000) > MAX_PLAUSIBLE_DECODE_TPS);
      const decodeMs =
        clampedDecodeMs !== undefined &&
        !isBufferedTokenBurst &&
        isPlausibleDecodeWindow(outputTokens, clampedDecodeMs)
          ? clampedDecodeMs
          : undefined;

      steps.push({
        seq: seq ?? index,
        timestampMs: endMs ?? stepStartMs ?? 0,
        model,
        uncachedInputTokens,
        cachedInputTokens,
        cacheCreationTokens,
        outputTokens,
        reasoningTokens,
        ttftMs,
        decodeMs,
        modelDurationMs,
        isBufferedTokenBurst,
      });
    }
  }

  const projectedTokens =
    pressureTokens !== undefined
      ? Math.max(0, pressureTokens + surfaceDeltaSinceSample)
      : undefined;

  return {
    sessionId,
    parentSessionId,
    rootSessionId,
    delegationDepth,
    maxSeq,
    steps,
    contextInjections,
    turnEndSeqs,
    turnEnds,
    retryEvents,
    subagentCallSeqs,
    referencedChildSessions,
    surfacePressure: {
      ...(surfaceContextWindow === undefined ? {} : { contextWindow: surfaceContextWindow }),
      ...(pressureTokens === undefined ? {} : { pressureTokens }),
      ...(projectedTokens === undefined ? {} : { projectedTokens }),
      ...(lastCompactionSeq === undefined ? {} : { lastCompactionSeq }),
    },
  };
}

export interface DshLiveTokenUsage {
  readonly contextUsedTokens?: number;
  readonly contextMaxTokens?: number;
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly reasoningOutputTokens: number;
  readonly ttftMs?: number;
  readonly decodeMs?: number;
  readonly decodedOutputTokens?: number;
  readonly durationMs?: number;
  readonly latestStepOutputTokens?: number;
  readonly latestStepDecodeMs?: number;
}

export interface DshTurnUsageDelta {
  readonly usage: TurnTokenUsage;
  readonly liveTokenUsage: DshLiveTokenUsage;
  readonly models: ReadonlyArray<string>;
  readonly stepCount: number;
  readonly hasTurnEnd: boolean;
  readonly tornFrame: boolean;
  readonly contextInjections?: ReadonlyArray<DshContextInjectionEvent>;
}

export interface DshTurnLiveStatus {
  readonly changed: boolean;
  readonly latestRetry?: DshRetryDiagnosticEvent;
  readonly terminalError?: {
    readonly seq: number;
    readonly status: string;
    readonly message: string;
  };
}

export interface DshTurnUsageWatcher {
  readonly baselineSeq: number;
  readonly readTurnDelta: () => DshTurnUsageDelta | undefined;
  readonly readTurnDeltaAsync: () => Promise<DshTurnUsageDelta | undefined>;
  readonly pollLiveStatusAsync: () => Promise<DshTurnLiveStatus | undefined>;
  readonly readContextInjections: () => ReadonlyArray<DshContextInjectionEvent>;
  readonly readContextInjectionsAsync: () => Promise<ReadonlyArray<DshContextInjectionEvent>>;
  readonly collectFinal: () => Promise<DshTurnUsageDelta | undefined>;
}

export interface MakeDshTurnUsageWatcherInput {
  readonly dshHome: string;
  readonly sessionId: string;
  readonly cwd?: string;
  /** Max wall-clock ms `collectFinal()` may wait for DSH's write-behind batch flush. */
  readonly settleWaitMs?: number;
  /** Optional minimum interval between sibling directory scans (default 500ms). */
  readonly childScanMinIntervalMs?: number;
}

function readDshSessionFileSync(filePath: string): DecodedDshSessionJsonl | undefined {
  try {
    const buffer = NodeFS.readFileSync(filePath);
    return decodeDshSessionJsonlInternal(buffer);
  } catch {
    return undefined;
  }
}

async function readDshSessionFileAsync(
  filePath: string,
): Promise<DecodedDshSessionJsonl | undefined> {
  try {
    const buffer = await NodeFSP.readFile(filePath);
    return await decodeDshSessionJsonlInternalAsync(buffer);
  } catch {
    return undefined;
  }
}

function sleepRealMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function runBoundedAsync<T, R>(
  items: ReadonlyArray<T>,
  concurrency: number,
  workerFn: (item: T, index: number) => Promise<R>,
): Promise<Array<R>> {
  const results: Array<R> = Array.from({ length: items.length });
  const iterator = items.entries();
  const limit = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: limit }, async () => {
      for (const [index, item] of iterator) {
        results[index] = await workerFn(item, index);
      }
    }),
  );
  return results;
}

/**
 * Watches a live DSH session's on-disk `session.v4.jsonl.zstd` (or `.jsonl`) log for one
 * turn, capturing the baseline `seq` before `session/prompt` runs and aggregating all newly
 * committed `assistant/message` steps on demand (mid-turn and at turn completion).
 */
export function makeDshTurnUsageWatcher(input: MakeDshTurnUsageWatcherInput): DshTurnUsageWatcher {
  const { dshHome, sessionId, cwd } = input;
  const settleWaitMs = input.settleWaitMs ?? DEFAULT_FINAL_SETTLE_WAIT_MS;
  const childScanMinIntervalMs = Math.max(
    0,
    input.childScanMinIntervalMs ?? CHILD_DISCOVERY_MIN_INTERVAL_MS,
  );
  const turnStartWallClockMs = Date.now();

  const initialFile = findDshSessionFile(dshHome, sessionId, cwd);
  let lastStat:
    | { readonly filePath: string; readonly mtimeMs: number; readonly size: number }
    | undefined;
  let lastParsed: ParsedDshSessionLog | undefined;
  let lastTornFrame = false;
  let lastDelta: DshTurnUsageDelta | undefined;
  let lastDeltaComputedForStat = false;
  let initialProjectDirMtimeMs: number | undefined;
  if (initialFile !== undefined) {
    try {
      const st = NodeFS.statSync(initialFile);
      if (st.isFile()) {
        lastStat = { filePath: initialFile, mtimeMs: st.mtimeMs, size: st.size };
      }
    } catch {
      // ignore
    }
    try {
      const projectDir = NodePath.dirname(NodePath.dirname(initialFile));
      initialProjectDirMtimeMs = NodeFS.statSync(projectDir).mtimeMs;
    } catch {
      // ignore
    }
  }
  const initialDecoded =
    initialFile === undefined ? undefined : readDshSessionFileSync(initialFile);
  if (initialDecoded !== undefined) {
    lastParsed = parseDshSessionRecords(initialDecoded.records);
    lastTornFrame = initialDecoded.tornFrame;
  }
  const baselineSeq = lastParsed?.maxSeq ?? 0;
  const baselineMaxTimestampMs =
    lastParsed?.steps.reduce((max, step) => Math.max(max, step.timestampMs), 0) ?? 0;
  const childParseCache = new Map<
    string,
    { readonly mtimeMs: number; readonly size: number; readonly parsed: ParsedDshSessionLog }
  >();
  const childBaselineSeqs = new Map<string, number>();

  type DiscoveredChildLog = { readonly id: string; readonly parsed: ParsedDshSessionLog };
  let cachedChildLogs: ReadonlyArray<DiscoveredChildLog> = [];
  let childLogsVersion = 0;
  let lastComputedChildLogsVersion = -1;
  let lastChildScanAtMs = 0;
  let pendingChildRefresh: Promise<void> | undefined;
  let finalSiblingCheckStatKey: string | undefined;

  const readParsedChildFileAsync = async (
    filePath: string,
    prefetchedStat?: NodeFS.Stats,
  ): Promise<ParsedDshSessionLog | undefined> => {
    let stat: NodeFS.Stats;
    if (prefetchedStat !== undefined) {
      stat = prefetchedStat;
    } else {
      try {
        stat = await NodeFSP.stat(filePath);
      } catch {
        return undefined;
      }
    }
    if (!stat.isFile()) return undefined;
    const cached = childParseCache.get(filePath);
    if (cached !== undefined && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.parsed;
    }
    const decoded = await readDshSessionFileAsync(filePath);
    if (decoded === undefined) return undefined;
    const parsed = parseDshSessionRecords(decoded.records, { skipSeededPrefix: true });
    childParseCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, parsed });
    return parsed;
  };

  /**
   * Asynchronously discovers descendant DSH subagent logs. Probes exact `referencedIds` paths first
   * and only scans sibling directories under `projectDir` when `options.scanSiblings` is true.
   */
  const discoverDescendantChildLogs = async (
    parentFilePath: string | undefined,
    referencedIds: ReadonlyArray<string>,
    options: { readonly scanSiblings: boolean },
  ): Promise<ReadonlyArray<DiscoveredChildLog>> => {
    const candidates = new Map<string, ParsedDshSessionLog>();
    const normalizedParent =
      parentFilePath === undefined ? undefined : NodePath.resolve(parentFilePath);

    // 1. Prioritize exact `referencedIds` paths before any sibling directory walk.
    const uniqueRefs = [...new Set(referencedIds)].filter((refId) => refId !== sessionId);
    if (uniqueRefs.length > 0) {
      const refMatches = await runBoundedAsync(uniqueRefs, DSH_SCAN_CONCURRENCY, async (refId) => {
        const refFile = await findDshSessionFileAsync(dshHome, refId, cwd);
        if (refFile === undefined) return undefined;
        const parsed = await readParsedChildFileAsync(refFile.filePath, refFile.stat);
        if (parsed === undefined) return undefined;
        return { id: parsed.sessionId ?? refId, parsed };
      });
      for (const item of refMatches) {
        if (item !== undefined) {
          candidates.set(item.id, item.parsed);
        }
      }
    }

    // 2. Scan sibling directories only when needed (async readdir + async stat + async Zstd).
    if (options.scanSiblings && parentFilePath !== undefined) {
      const parentSessionDir = NodePath.dirname(parentFilePath);
      const projectDir = NodePath.dirname(parentSessionDir);
      let entries: ReadonlyArray<NodeFS.Dirent>;
      try {
        entries = await NodeFSP.readdir(projectDir, { withFileTypes: true });
      } catch {
        entries = [];
      }
      const dirEntries = entries.filter((entry) => entry.isDirectory());
      const probedSiblings = await runBoundedAsync(
        dirEntries,
        DSH_SCAN_CONCURRENCY,
        async (entry) => {
          const candidateDir = NodePath.join(projectDir, entry.name);
          const match = await findBestSessionFileInDirAsync(candidateDir);
          if (match === undefined) return undefined;
          if (
            normalizedParent !== undefined &&
            NodePath.resolve(match.filePath) === normalizedParent
          ) {
            return undefined;
          }
          return {
            entryName: entry.name,
            candidateFile: match.filePath,
            stat: match.stat,
            mtimeMs: match.stat.mtimeMs,
          };
        },
      );
      const siblingFiles = probedSiblings.filter(
        (item): item is NonNullable<typeof item> => item !== undefined,
      );
      // Prioritize newest 64 sibling sessions so active projects with >64 historical sessions never truncate fresh children.
      siblingFiles.sort((left, right) => right.mtimeMs - left.mtimeMs);
      const topSiblings = siblingFiles.slice(0, 64);
      const parsedSiblings = await runBoundedAsync(
        topSiblings,
        DSH_SCAN_CONCURRENCY,
        async (item) => {
          const parsed = await readParsedChildFileAsync(item.candidateFile, item.stat);
          if (parsed === undefined) return undefined;
          const childId = parsed.sessionId ?? item.entryName;
          return childId && childId !== sessionId ? { id: childId, parsed } : undefined;
        },
      );
      for (const item of parsedSiblings) {
        if (item !== undefined && !candidates.has(item.id)) {
          candidates.set(item.id, item.parsed);
        }
      }
    }

    const explicitRefSet = new Set(referencedIds);
    const knownLineage = new Set<string>([sessionId]);
    const matched = new Map<string, ParsedDshSessionLog>();
    let expanded = true;
    while (expanded) {
      expanded = false;
      for (const [childId, parsed] of candidates) {
        if (matched.has(childId)) continue;
        const isDirectOrTransitiveChild =
          explicitRefSet.has(childId) ||
          (parsed.parentSessionId !== undefined && knownLineage.has(parsed.parentSessionId)) ||
          (parsed.rootSessionId !== undefined && knownLineage.has(parsed.rootSessionId));
        if (isDirectOrTransitiveChild) {
          matched.set(childId, parsed);
          knownLineage.add(childId);
          expanded = true;
        }
      }
    }
    return [...matched.entries()].map(([id, parsed]) => ({ id, parsed }));
  };

  // Only baseline pre-existing child sessions asynchronously when prior turns already had subagent activity.
  const initialBaselinePromise: Promise<void> | undefined =
    initialFile !== undefined &&
    baselineSeq > 0 &&
    lastParsed !== undefined &&
    (lastParsed.subagentCallSeqs.length > 0 || lastParsed.referencedChildSessions.length > 0)
      ? (async () => {
          const priorRefs = lastParsed.referencedChildSessions.map((entry) => entry.sessionId);
          const scanSiblings = lastParsed.subagentCallSeqs.length > 0 || priorRefs.length === 0;
          const priorChildren = await discoverDescendantChildLogs(initialFile, priorRefs, {
            scanSiblings,
          });
          for (const child of priorChildren) {
            let baseSeq = child.parsed.maxSeq;
            if (baselineMaxTimestampMs > 0) {
              const hasNewerStep = child.parsed.steps.some(
                (step) => step.timestampMs > baselineMaxTimestampMs,
              );
              if (hasNewerStep) {
                baseSeq = child.parsed.steps.reduce(
                  (max, step) =>
                    step.timestampMs <= baselineMaxTimestampMs ? Math.max(max, step.seq) : max,
                  0,
                );
              }
            }
            childBaselineSeqs.set(child.id, baseSeq);
          }
        })().catch(() => {})
      : undefined;

  type ParsedParentState = {
    readonly filePath: string;
    readonly mtimeMs: number;
    readonly size: number;
    readonly parsed: ParsedDshSessionLog;
    readonly tornFrame: boolean;
    readonly changed: boolean;
  };

  const ensureParsed = (): ParsedParentState | undefined => {
    const filePath = findDshSessionFile(dshHome, sessionId, cwd);
    if (filePath === undefined) return undefined;
    let stat: NodeFS.Stats | undefined;
    try {
      stat = NodeFS.statSync(filePath);
    } catch {
      return undefined;
    }
    if (
      lastStat !== undefined &&
      lastParsed !== undefined &&
      lastStat.filePath === filePath &&
      lastStat.mtimeMs === stat.mtimeMs &&
      lastStat.size === stat.size
    ) {
      return {
        filePath,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        parsed: lastParsed,
        tornFrame: lastTornFrame,
        changed: false,
      };
    }
    const decoded = readDshSessionFileSync(filePath);
    if (decoded === undefined) return undefined;
    const parsed = parseDshSessionRecords(decoded.records);
    lastStat = { filePath, mtimeMs: stat.mtimeMs, size: stat.size };
    lastParsed = parsed;
    lastTornFrame = decoded.tornFrame;
    lastDeltaComputedForStat = false;
    return {
      filePath,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      parsed,
      tornFrame: decoded.tornFrame,
      changed: true,
    };
  };

  const ensureParsedAsync = async (): Promise<ParsedParentState | undefined> => {
    const match = await findDshSessionFileAsync(dshHome, sessionId, cwd);
    if (match === undefined) return undefined;
    const { filePath, stat } = match;
    if (
      lastStat !== undefined &&
      lastParsed !== undefined &&
      lastStat.filePath === filePath &&
      lastStat.mtimeMs === stat.mtimeMs &&
      lastStat.size === stat.size
    ) {
      return {
        filePath,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        parsed: lastParsed,
        tornFrame: lastTornFrame,
        changed: false,
      };
    }
    const decoded = await readDshSessionFileAsync(filePath);
    if (decoded === undefined) return undefined;
    const parsed = parseDshSessionRecords(decoded.records);
    lastStat = { filePath, mtimeMs: stat.mtimeMs, size: stat.size };
    lastParsed = parsed;
    lastTornFrame = decoded.tornFrame;
    lastDeltaComputedForStat = false;
    return {
      filePath,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      parsed,
      tornFrame: decoded.tornFrame,
      changed: true,
    };
  };

  const computeTurnDelta = (
    state: ParsedParentState,
    childLogs: ReadonlyArray<DiscoveredChildLog>,
    turnHasSubagentCall: boolean,
  ): DshTurnUsageDelta | undefined => {
    const { parsed, tornFrame } = state;
    let childInputTokens = 0;
    let childOutputTokens = 0;
    let hasNewChildSteps = false;
    for (const child of childLogs) {
      const childBase = childBaselineSeqs.get(child.id) ?? 0;
      for (const step of child.parsed.steps) {
        if (step.seq <= childBase) continue;
        hasNewChildSteps = true;
        childInputTokens +=
          step.uncachedInputTokens + step.cachedInputTokens + step.cacheCreationTokens;
        childOutputTokens += step.outputTokens;
      }
    }
    if (
      !state.changed &&
      lastDeltaComputedForStat &&
      childLogsVersion === lastComputedChildLogsVersion
    ) {
      return lastDelta;
    }
    const turnSteps = parsed.steps.filter((step) => step.seq > baselineSeq);
    if (turnSteps.length === 0 && childInputTokens + childOutputTokens === 0) {
      lastDelta = undefined;
      lastDeltaComputedForStat = true;
      lastComputedChildLogsVersion = childLogsVersion;
      return undefined;
    }

    let uncachedInput = 0;
    let cachedInput = 0;
    let cacheCreation = 0;
    let outputTokens = 0;
    let reasoningTokens = 0;
    let modelDurationSum = 0;
    let hasModelDuration = false;
    let decodeSum = 0;
    let decodedOutputTokensSum = 0;
    let outputStepsCount = 0;
    let decodedOutputStepsCount = 0;
    let ttftSum = 0;
    let ttftCount = 0;
    let latestStepOutputTokens: number | undefined;
    let latestStepDecodeMs: number | undefined;
    const models: Array<string> = [];

    for (const step of turnSteps) {
      uncachedInput += step.uncachedInputTokens;
      cachedInput += step.cachedInputTokens;
      cacheCreation += step.cacheCreationTokens;
      outputTokens += step.outputTokens;
      reasoningTokens += step.reasoningTokens;
      if (step.modelDurationMs !== undefined) {
        modelDurationSum += step.modelDurationMs;
        hasModelDuration = true;
      }
      if (step.outputTokens > 0) {
        outputStepsCount += 1;
        if (step.decodeMs !== undefined) {
          decodeSum += step.decodeMs;
          decodedOutputTokensSum += step.outputTokens;
          decodedOutputStepsCount += 1;
          latestStepOutputTokens = step.outputTokens;
          latestStepDecodeMs = step.decodeMs;
        }
      }
      if (step.ttftMs !== undefined) {
        ttftSum += step.ttftMs;
        ttftCount += 1;
      }
      if (step.model !== undefined && !models.includes(step.model)) {
        models.push(step.model);
      }
    }

    const latestStep = turnSteps.at(-1);
    const latestStepContextUsed =
      latestStep === undefined
        ? undefined
        : latestStep.uncachedInputTokens +
          latestStep.cachedInputTokens +
          latestStep.cacheCreationTokens +
          latestStep.outputTokens;
    // Prefer DSH Magpie's real-time retained-surface projection (`projectedTokens = pressure + Δsurface`)
    // whenever compaction/pruning or surface tracking is active; otherwise fall back to latest single-step occupancy.
    const surfaceProjected = parsed.surfacePressure.projectedTokens;
    const contextUsedTokens =
      surfaceProjected !== undefined &&
      (parsed.surfacePressure.lastCompactionSeq !== undefined ||
        latestStepContextUsed === undefined)
        ? surfaceProjected
        : (latestStepContextUsed ?? surfaceProjected);
    const contextMaxTokens = parsed.surfacePressure.contextWindow;
    const totalInputTokens = uncachedInput + cachedInput + cacheCreation;
    const clampedReasoning = Math.min(outputTokens, reasoningTokens);
    const modelDurationMs = hasModelDuration
      ? Math.max(0, Math.round(modelDurationSum))
      : undefined;
    const hasFullDecodeCoverage =
      outputStepsCount > 0 && decodedOutputStepsCount === outputStepsCount;
    const hasQualifiedPartialDecodeCoverage =
      !hasFullDecodeCoverage &&
      decodedOutputStepsCount > 0 &&
      decodedOutputTokensSum >= MIN_PARTIAL_DECODE_TOKENS &&
      outputTokens > 0 &&
      decodedOutputTokensSum / outputTokens >= MIN_PARTIAL_DECODE_COVERAGE;
    const rawAggregatedDecodeMs =
      hasFullDecodeCoverage || hasQualifiedPartialDecodeCoverage
        ? Math.max(0, Math.round(decodeSum))
        : undefined;
    const clampedAggregatedDecodeMs =
      rawAggregatedDecodeMs === undefined
        ? undefined
        : modelDurationMs === undefined
          ? rawAggregatedDecodeMs
          : Math.min(rawAggregatedDecodeMs, modelDurationMs);
    const pairedDecodedTokens = hasFullDecodeCoverage
      ? outputTokens
      : hasQualifiedPartialDecodeCoverage
        ? decodedOutputTokensSum
        : 0;
    const decodeMs =
      clampedAggregatedDecodeMs !== undefined &&
      isPlausibleDecodeWindow(pairedDecodedTokens, clampedAggregatedDecodeMs)
        ? clampedAggregatedDecodeMs
        : undefined;
    const decodedOutputTokens =
      decodeMs !== undefined && pairedDecodedTokens > 0 ? pairedDecodedTokens : undefined;
    const rawAvgTtftMs = ttftCount > 0 ? Math.max(0, Math.round(ttftSum / ttftCount)) : undefined;
    const ttftMs =
      rawAvgTtftMs === undefined
        ? undefined
        : modelDurationMs === undefined
          ? rawAvgTtftMs
          : Math.min(rawAvgTtftMs, modelDurationMs);

    const hasTurnEnd = parsed.turnEndSeqs.some((seq) => seq > baselineSeq);
    const hasSubagents =
      turnHasSubagentCall || hasNewChildSteps || childInputTokens + childOutputTokens > 0;

    const usage: TurnTokenUsage = {
      usageScope: "main_agent",
      usageStatus: "complete",
      hasSubagents,
      inputTokens: totalInputTokens,
      outputTokens,
      cachedInputTokens: cachedInput,
      cacheCreationTokens: cacheCreation,
      reasoningTokens: clampedReasoning,
      ...(childInputTokens + childOutputTokens > 0
        ? { otherUsage: { inputTokens: childInputTokens, outputTokens: childOutputTokens } }
        : {}),
      ...(models.length > 0 ? { models } : {}),
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      ...(decodeMs !== undefined ? { decodeMs } : {}),
      ...(decodedOutputTokens !== undefined ? { decodedOutputTokens } : {}),
      ...(modelDurationMs !== undefined ? { modelDurationMs } : {}),
      ...(latestStepOutputTokens !== undefined && latestStepDecodeMs !== undefined
        ? { latestStepOutputTokens, latestStepDecodeMs }
        : {}),
    };

    const liveTokenUsage: DshLiveTokenUsage = {
      ...(contextUsedTokens !== undefined && contextUsedTokens > 0 ? { contextUsedTokens } : {}),
      ...(contextMaxTokens !== undefined && contextMaxTokens > 0 ? { contextMaxTokens } : {}),
      inputTokens: totalInputTokens,
      cachedInputTokens: cachedInput,
      cacheCreationTokens: cacheCreation,
      outputTokens,
      reasoningOutputTokens: clampedReasoning,
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      ...(decodeMs !== undefined ? { decodeMs } : {}),
      ...(decodedOutputTokens !== undefined ? { decodedOutputTokens } : {}),
      ...(modelDurationMs !== undefined ? { durationMs: modelDurationMs } : {}),
      ...(latestStepOutputTokens !== undefined && latestStepDecodeMs !== undefined
        ? { latestStepOutputTokens, latestStepDecodeMs }
        : {}),
    };

    const turnContextInjections = parsed.contextInjections.filter(
      (entry) => entry.seq > baselineSeq,
    );

    const result: DshTurnUsageDelta = {
      usage,
      liveTokenUsage,
      models,
      stepCount: turnSteps.length,
      hasTurnEnd,
      tornFrame,
      ...(turnContextInjections.length > 0 ? { contextInjections: turnContextInjections } : {}),
    };
    lastDelta = result;
    lastDeltaComputedForStat = true;
    lastComputedChildLogsVersion = childLogsVersion;
    return result;
  };

  const scheduleAsyncChildRefresh = (
    filePath: string,
    turnReferencedChildIds: ReadonlyArray<string>,
    scanSiblings: boolean,
  ): void => {
    if (pendingChildRefresh !== undefined) return;
    lastChildScanAtMs = Date.now();
    pendingChildRefresh = (async () => {
      if (initialBaselinePromise !== undefined) {
        await initialBaselinePromise;
      }
      const discovered = await discoverDescendantChildLogs(filePath, turnReferencedChildIds, {
        scanSiblings,
      });
      cachedChildLogs = discovered;
      childLogsVersion += 1;
    })()
      .catch(() => {})
      .finally(() => {
        pendingChildRefresh = undefined;
      });
  };

  const readContextInjections = (): ReadonlyArray<DshContextInjectionEvent> => {
    const state = ensureParsed();
    if (state === undefined) return [];
    return state.parsed.contextInjections.filter((entry) => entry.seq > baselineSeq);
  };

  const readContextInjectionsAsync = async (): Promise<ReadonlyArray<DshContextInjectionEvent>> => {
    const state = await ensureParsedAsync();
    if (state === undefined) return [];
    return state.parsed.contextInjections.filter((entry) => entry.seq > baselineSeq);
  };

  const readTurnDelta = (): DshTurnUsageDelta | undefined => {
    const state = ensureParsed();
    if (state === undefined) return undefined;
    const { filePath, parsed } = state;
    const turnReferencedChildIds = parsed.referencedChildSessions
      .filter((entry) => entry.seq > baselineSeq)
      .map((entry) => entry.sessionId);
    const turnHasSubagentCall = parsed.subagentCallSeqs.some((seq) => seq > baselineSeq);
    const hasChildSignal =
      turnHasSubagentCall || turnReferencedChildIds.length > 0 || childBaselineSeqs.size > 0;

    // Never block the main event loop with synchronous sibling scans: kick off async refresh
    // only when subagent signals exist and either parent changed or min scan interval elapsed.
    if (
      hasChildSignal &&
      (state.changed ||
        lastChildScanAtMs === 0 ||
        Date.now() - lastChildScanAtMs >= childScanMinIntervalMs)
    ) {
      const scanSiblings = turnReferencedChildIds.length === 0;
      scheduleAsyncChildRefresh(filePath, turnReferencedChildIds, scanSiblings);
    }

    return computeTurnDelta(state, cachedChildLogs, turnHasSubagentCall);
  };

  const readTurnDeltaAsyncInternal = async (options?: {
    readonly forceFinalSiblingCheck?: boolean;
  }): Promise<DshTurnUsageDelta | undefined> => {
    const state = await ensureParsedAsync();
    if (state === undefined) return undefined;
    if (initialBaselinePromise !== undefined) {
      await initialBaselinePromise;
    }
    const { filePath, parsed } = state;
    const turnReferencedChildIds = parsed.referencedChildSessions
      .filter((entry) => entry.seq > baselineSeq)
      .map((entry) => entry.sessionId);
    const turnHasSubagentCall = parsed.subagentCallSeqs.some((seq) => seq > baselineSeq);
    const hasChildSignal =
      turnHasSubagentCall || turnReferencedChildIds.length > 0 || childBaselineSeqs.size > 0;
    const now = Date.now();
    const intervalElapsed =
      lastChildScanAtMs === 0 || now - lastChildScanAtMs >= childScanMinIntervalMs;

    if (hasChildSignal && (state.changed || intervalElapsed || options?.forceFinalSiblingCheck)) {
      const scanSiblings = turnReferencedChildIds.length === 0;
      lastChildScanAtMs = now;
      cachedChildLogs = await discoverDescendantChildLogs(filePath, turnReferencedChildIds, {
        scanSiblings,
      });
      childLogsVersion += 1;
    } else if (!hasChildSignal && options?.forceFinalSiblingCheck === true) {
      // Once at turn finalization, check if the project directory itself was modified during this
      // turn (a single async stat) so un-signaled delegated children are still attributed without
      // ever scanning sibling directories during steady-state turns or 40ms polling loops.
      const statKey = `${filePath}\0${state.mtimeMs}\0${state.size}`;
      if (finalSiblingCheckStatKey !== statKey) {
        finalSiblingCheckStatKey = statKey;
        const projectDir = NodePath.dirname(NodePath.dirname(filePath));
        let shouldCheckUnreferencedSiblings = false;
        try {
          const dirStat = await NodeFSP.stat(projectDir);
          if (
            initialProjectDirMtimeMs === undefined ||
            dirStat.mtimeMs !== initialProjectDirMtimeMs ||
            Math.abs(turnStartWallClockMs - initialProjectDirMtimeMs) < 100
          ) {
            shouldCheckUnreferencedSiblings = true;
          }
        } catch {
          shouldCheckUnreferencedSiblings = false;
        }
        if (shouldCheckUnreferencedSiblings) {
          lastChildScanAtMs = now;
          cachedChildLogs = await discoverDescendantChildLogs(filePath, [], {
            scanSiblings: true,
          });
          childLogsVersion += 1;
        }
      }
    }

    return computeTurnDelta(state, cachedChildLogs, turnHasSubagentCall);
  };

  const readTurnDeltaAsync = (): Promise<DshTurnUsageDelta | undefined> =>
    readTurnDeltaAsyncInternal();

  const collectFinal = async (): Promise<DshTurnUsageDelta | undefined> => {
    let latest = await readTurnDeltaAsyncInternal();
    if (latest !== undefined && latest.hasTurnEnd && !latest.tornFrame) {
      return (await readTurnDeltaAsyncInternal({ forceFinalSiblingCheck: true })) ?? latest;
    }
    if (settleWaitMs <= 0) {
      if (latest !== undefined) {
        return (await readTurnDeltaAsyncInternal({ forceFinalSiblingCheck: true })) ?? latest;
      }
      return latest;
    }
    const deadline = Date.now() + settleWaitMs;
    while (Date.now() < deadline) {
      const remaining = deadline - Date.now();
      await sleepRealMs(Math.min(FINAL_SETTLE_POLL_INTERVAL_MS, Math.max(1, remaining)));
      const next = await readTurnDeltaAsyncInternal();
      if (next !== undefined) {
        latest = next;
        if (next.hasTurnEnd && !next.tornFrame) {
          return (await readTurnDeltaAsyncInternal({ forceFinalSiblingCheck: true })) ?? next;
        }
      }
    }
    if (latest !== undefined) {
      return (await readTurnDeltaAsyncInternal({ forceFinalSiblingCheck: true })) ?? latest;
    }
    return latest;
  };

  const pollLiveStatusAsync = async (): Promise<DshTurnLiveStatus | undefined> => {
    const state = await ensureParsedAsync();
    if (state === undefined) return undefined;
    const { parsed, changed } = state;
    const turnRetries = parsed.retryEvents.filter((event) => event.seq > baselineSeq);
    const latestRetry = turnRetries.at(-1);
    const turnEnds = parsed.turnEnds.filter((entry) => entry.seq > baselineSeq);
    const latestEnd = turnEnds.at(-1);
    const terminalStatus = latestEnd?.status;
    const isTerminalFailure =
      terminalStatus === "error" ||
      terminalStatus === "failed" ||
      terminalStatus === "aborted" ||
      terminalStatus === "blocked";
    const terminalError =
      latestEnd !== undefined && isTerminalFailure
        ? {
            seq: latestEnd.seq,
            status: terminalStatus,
            message:
              latestEnd.errorMessage ??
              latestEnd.reason ??
              `DSH 会话以终态 ${terminalStatus} 结束。`,
          }
        : undefined;
    return {
      changed,
      ...(latestRetry === undefined ? {} : { latestRetry }),
      ...(terminalError === undefined ? {} : { terminalError }),
    };
  };

  return {
    baselineSeq,
    readTurnDelta,
    readTurnDeltaAsync,
    pollLiveStatusAsync,
    readContextInjections,
    readContextInjectionsAsync,
    collectFinal,
  };
}

export interface CachedDshUsageFile {
  readonly mtimeMs: number;
  readonly size: number;
  readonly records: ReadonlyArray<UsageRecord>;
}

export type DshUsageFileCache = Map<string, CachedDshUsageFile>;

class BoundedLruDshUsageFileCache extends Map<string, CachedDshUsageFile> {
  private readonly maxEntries: number;

  constructor(maxEntries: number) {
    super();
    this.maxEntries = Math.max(1, Math.trunc(maxEntries));
  }

  override get(key: string): CachedDshUsageFile | undefined {
    const value = super.get(key);
    if (value !== undefined) {
      super.delete(key);
      super.set(key, value);
    }
    return value;
  }

  override set(key: string, value: CachedDshUsageFile): this {
    if (super.has(key)) {
      super.delete(key);
    } else if (this.size >= this.maxEntries) {
      const oldestKey = this.keys().next().value;
      if (oldestKey !== undefined) {
        super.delete(oldestKey);
      }
    }
    return super.set(key, value);
  }
}

export function makeDshUsageFileCache(
  maxEntries = DEFAULT_DSH_USAGE_FILE_CACHE_MAX_ENTRIES,
): DshUsageFileCache {
  return new BoundedLruDshUsageFileCache(maxEntries);
}

export interface ScanDshUsageInput {
  readonly dshHome: string;
  readonly sinceMs?: number;
  readonly untilMs?: number;
  readonly cache?: DshUsageFileCache;
  /**
   * Optional persistent disk cache path keyed by `(filePath, mtimeMs, size)`.
   * Pass `null` to explicitly disable disk persistence. When omitted outside test runners,
   * defaults to `<prismuxHome>/cache/dsh-usage-cache-v1.json`.
   */
  readonly cachePath?: string | null;
}

export interface DshUsageScannedFile {
  readonly path: string;
  readonly records: ReadonlyArray<UsageRecord>;
}

export interface DshUsageScanFilesResult {
  readonly sessionsDir: string;
  readonly missing: boolean;
  readonly error: boolean;
  readonly files: ReadonlyArray<DshUsageScannedFile>;
}

interface PersistedDshUsageDiskCacheEntry {
  readonly filePath: string;
  readonly mtimeMs: number;
  readonly size: number;
  readonly records: ReadonlyArray<UsageRecord>;
}

interface PersistedDshUsageDiskCache {
  readonly schemaVersion: typeof DSH_USAGE_DISK_CACHE_SCHEMA_VERSION;
  readonly entries: ReadonlyArray<PersistedDshUsageDiskCacheEntry>;
}

const hydratedDiskCachePaths = new WeakMap<DshUsageFileCache, Set<string>>();

/**
 * Resolves the default persistent disk cache file for DSH historical usage scans:
 * `<PRISMUX_DATA_DIR | PRISMUX_HOME | ~/.prismux>/cache/dsh-usage-cache-v1.json`.
 * Returns `undefined` inside automated test runners unless `PRISMUX_DATA_DIR` / `PRISMUX_HOME`
 * is explicitly set so tests never touch the user's real `~/.prismux` directory.
 */
export function resolveDefaultDshUsageCachePath(
  env: NodeJS.ProcessEnv = HostProcess.Environment.defaultValue(),
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
): string | undefined {
  const pathApi = platform === "win32" ? NodePath.win32 : NodePath.posix;
  const explicitDataDir =
    readEnvValue(env, "PRISMUX_DATA_DIR", platform) ?? readEnvValue(env, "PRISMUX_HOME", platform);
  if (explicitDataDir !== undefined) {
    const resolvedHome = resolveEnvHome(env, platform) ?? NodeOS.homedir();
    const baseDir = expandTildePath(explicitDataDir, resolvedHome, pathApi);
    return pathApi.join(baseDir, "cache", DSH_USAGE_DISK_CACHE_FILE_NAME);
  }
  const isTestRunner =
    readEnvValue(env, "VITEST", platform) !== undefined ||
    readEnvValue(env, "NODE_TEST_CONTEXT", platform) !== undefined ||
    readEnvValue(env, "NODE_ENV", platform)?.toLowerCase() === "test";
  if (isTestRunner) {
    return undefined;
  }
  const homeDir = resolveEnvHome(env, platform) ?? NodeOS.homedir();
  return pathApi.join(homeDir, ".prismux", "cache", DSH_USAGE_DISK_CACHE_FILE_NAME);
}

function isValidPersistedUsageRecord(value: unknown): value is UsageRecord {
  const rec = asRecord(value);
  if (rec === undefined) return false;
  if (rec.provider !== "dsh") return false;
  if (typeof rec.timestampMs !== "number" || !Number.isFinite(rec.timestampMs)) return false;
  if (typeof rec.model !== "string" || typeof rec.sessionId !== "string") return false;
  if (rec.speed !== "standard" && rec.speed !== "fast" && rec.speed !== "ultrafast") return false;
  if (rec.reportedCostUsd !== null && typeof rec.reportedCostUsd !== "number") return false;
  if (rec.dedupeKey !== null && typeof rec.dedupeKey !== "string") return false;
  const totals = asRecord(rec.totals);
  if (totals === undefined) return false;
  return (
    typeof totals.uncachedInputTokens === "number" &&
    Number.isFinite(totals.uncachedInputTokens) &&
    typeof totals.cachedInputTokens === "number" &&
    Number.isFinite(totals.cachedInputTokens) &&
    typeof totals.cacheCreationTokens === "number" &&
    Number.isFinite(totals.cacheCreationTokens) &&
    typeof totals.outputTokens === "number" &&
    Number.isFinite(totals.outputTokens) &&
    typeof totals.reasoningTokens === "number" &&
    Number.isFinite(totals.reasoningTokens)
  );
}

async function loadPersistedDshUsageCacheAsync(
  cachePath: string,
  expectedSchemaVersion: number = DSH_USAGE_DISK_CACHE_SCHEMA_VERSION,
): Promise<{
  readonly valid: boolean;
  readonly entries: ReadonlyArray<PersistedDshUsageDiskCacheEntry>;
}> {
  let raw: string;
  try {
    raw = await NodeFSP.readFile(cachePath, "utf8");
  } catch {
    return { valid: false, entries: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return { valid: false, entries: [] };
  }
  const doc = asRecord(parsed);
  if (
    doc === undefined ||
    doc.schemaVersion !== expectedSchemaVersion ||
    !Array.isArray(doc.entries)
  ) {
    return { valid: false, entries: [] };
  }
  const validEntries: Array<PersistedDshUsageDiskCacheEntry> = [];
  for (const item of doc.entries) {
    const rec = asRecord(item);
    if (
      rec === undefined ||
      typeof rec.filePath !== "string" ||
      rec.filePath.length === 0 ||
      typeof rec.mtimeMs !== "number" ||
      !Number.isFinite(rec.mtimeMs) ||
      typeof rec.size !== "number" ||
      !Number.isFinite(rec.size) ||
      rec.size < 0 ||
      !Array.isArray(rec.records)
    ) {
      return { valid: false, entries: [] };
    }
    const validatedRecords: Array<UsageRecord> = [];
    for (const r of rec.records) {
      if (!isValidPersistedUsageRecord(r)) {
        return { valid: false, entries: [] };
      }
      validatedRecords.push(r);
    }
    validEntries.push({
      filePath: rec.filePath,
      mtimeMs: rec.mtimeMs,
      size: rec.size,
      records: validatedRecords,
    });
  }
  return { valid: true, entries: validEntries };
}

async function savePersistedDshUsageCacheAsync(
  cachePath: string,
  cache: DshUsageFileCache,
): Promise<void> {
  const allEntries = [...cache.entries()];
  const boundedEntries =
    allEntries.length > DEFAULT_DSH_USAGE_FILE_CACHE_MAX_ENTRIES
      ? allEntries.slice(allEntries.length - DEFAULT_DSH_USAGE_FILE_CACHE_MAX_ENTRIES)
      : allEntries;
  const payload: PersistedDshUsageDiskCache = {
    schemaVersion: DSH_USAGE_DISK_CACHE_SCHEMA_VERSION,
    entries: boundedEntries.map(([filePath, entry]) => ({
      filePath,
      mtimeMs: entry.mtimeMs,
      size: entry.size,
      records: entry.records,
    })),
  };
  const dirPath = NodePath.dirname(cachePath);
  const tempPath = `${cachePath}.${NodeCrypto.randomUUID()}.tmp`;
  try {
    await NodeFSP.mkdir(dirPath, { recursive: true });
    await NodeFSP.writeFile(tempPath, JSON.stringify(payload), "utf8");
    await NodeFSP.rename(tempPath, cachePath);
  } catch {
    try {
      await NodeFSP.unlink(tempPath);
    } catch {
      // ignore cleanup errors
    }
  }
}

const FIRST_PARTY_LITELLM_PREFIXES = new Set([
  "anthropic",
  "deepseek",
  "gemini",
  "google",
  "meta",
  "mistral",
  "openai",
  "xai",
]);

/**
 * Resolves a LiteLLM rate-table model key for DSH models that carry a custom gateway prefix
 * (e.g. `dragon-api-max/claude-opus-5-5` → `claude-opus-5-5`).
 */
export function dshRateModel(model: string): string {
  const trimmed = model.trim();
  const firstSlash = trimmed.indexOf("/");
  if (firstSlash === -1) return trimmed;
  const prefix = trimmed.slice(0, firstSlash).toLowerCase();
  if (FIRST_PARTY_LITELLM_PREFIXES.has(prefix)) return trimmed;
  const lastSlash = trimmed.lastIndexOf("/");
  const bare = trimmed.slice(lastSlash + 1).trim();
  return bare.length > 0 ? bare : trimmed;
}

async function parseDshUsageFileRecordsAsync(
  filePath: string,
  fallbackSessionId: string,
): Promise<ReadonlyArray<UsageRecord>> {
  const decoded = await readDshSessionFileAsync(filePath);
  if (decoded === undefined) return [];
  const parsed = parseDshSessionRecords(decoded.records, { skipSeededPrefix: true });
  const sessionId = parsed.sessionId ?? fallbackSessionId;
  const records: Array<UsageRecord> = [];

  for (const step of parsed.steps) {
    if (step.timestampMs <= 0) continue;
    const totals = {
      uncachedInputTokens: step.uncachedInputTokens,
      cachedInputTokens: step.cachedInputTokens,
      cacheCreationTokens: step.cacheCreationTokens,
      outputTokens: step.outputTokens,
      reasoningTokens: step.reasoningTokens,
    };
    if (totalTokens(totals) === 0) continue;
    const model = step.model ?? "unknown";
    const rateModel = dshRateModel(model);
    const hasRejectedDecodeBurst =
      step.isBufferedTokenBurst ||
      (step.decodeMs === undefined &&
        step.ttftMs !== undefined &&
        step.modelDurationMs !== undefined &&
        step.modelDurationMs >= step.ttftMs &&
        !isPlausibleDecodeWindow(step.outputTokens, step.modelDurationMs - step.ttftMs));
    records.push({
      provider: "dsh",
      timestampMs: step.timestampMs,
      model,
      ...(rateModel !== model ? { rateModel } : {}),
      sessionId,
      totals,
      reportedCostUsd: null,
      speed: "standard",
      dedupeKey: `dsh:${sessionId}:${step.seq}`,
      ...(step.ttftMs !== undefined ? { ttftMs: step.ttftMs } : {}),
      ...(step.decodeMs !== undefined && step.decodeMs > 0 ? { decodeMs: step.decodeMs } : {}),
      ...(!hasRejectedDecodeBurst && step.modelDurationMs !== undefined && step.modelDurationMs > 0
        ? { durationMs: step.modelDurationMs }
        : {}),
    });
  }

  return records;
}

/**
 * Read-only loader returning all cached DSH usage file entries from `dsh-usage-cache-v2.json`
 * (plus any rescued entries from legacy `dsh-usage-cache-v1.json` for sessions already deleted
 * from disk), used by Prismux's persistent usage ledger backfill without mutating disk caches.
 */
export async function readPersistedDshUsageCacheFilesAsync(
  cachePath?: string,
): Promise<ReadonlyArray<DshUsageScannedFile>> {
  const resolvedPath =
    typeof cachePath === "string" && cachePath.trim().length > 0
      ? cachePath.trim()
      : resolveDefaultDshUsageCachePath();
  if (resolvedPath === undefined) return [];
  const loaded = await loadPersistedDshUsageCacheAsync(
    resolvedPath,
    DSH_USAGE_DISK_CACHE_SCHEMA_VERSION,
  );
  const byPath = new Map<string, DshUsageScannedFile>();
  if (loaded.valid) {
    for (const entry of loaded.entries) {
      byPath.set(entry.filePath, { path: entry.filePath, records: entry.records });
    }
  }
  // Rescue legacy v1 cache entries when upgrading from v1 -> v2 so deleted sessions never vanish.
  const legacyPath = NodePath.join(
    NodePath.dirname(resolvedPath),
    LEGACY_DSH_USAGE_DISK_CACHE_FILE_NAME,
  );
  if (legacyPath !== resolvedPath) {
    const legacyLoaded = await loadPersistedDshUsageCacheAsync(legacyPath, 1);
    if (legacyLoaded.valid) {
      for (const entry of legacyLoaded.entries) {
        if (!byPath.has(entry.filePath)) {
          byPath.set(entry.filePath, { path: entry.filePath, records: entry.records });
        }
      }
    }
  }
  return [...byPath.values()];
}

interface DshSessionScanTarget {
  readonly sessionDirPath: string;
  readonly fallbackSessionId: string;
  readonly preMatched?: BestSessionFileMatch;
}

async function collectDshSessionTargets(
  rootDir: string,
  targets: Array<DshSessionScanTarget>,
  seenDirs: Set<string>,
): Promise<{ readonly missing: boolean; readonly error: boolean }> {
  let topEntries: ReadonlyArray<NodeFS.Dirent>;
  try {
    topEntries = await NodeFSP.readdir(rootDir, { withFileTypes: true });
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code;
    const missing = code === "ENOENT" || code === "ENOTDIR";
    return { missing, error: !missing };
  }

  let error = false;
  for (const entry of topEntries) {
    if (!entry.isDirectory()) continue;
    const childPath = NodePath.join(rootDir, entry.name);
    // Support both `<root>/<project>/<session>/session*.jsonl(.zstd)` and
    // flat `<root>/<session>/session*.jsonl(.zstd)` (used by `dsh-session-archive/`).
    const directMatch = await findBestSessionFileInDirAsync(childPath);
    if (directMatch !== undefined) {
      if (!seenDirs.has(childPath)) {
        seenDirs.add(childPath);
        targets.push({
          sessionDirPath: childPath,
          fallbackSessionId: entry.name,
          preMatched: directMatch,
        });
      }
      continue;
    }

    let subEntries: ReadonlyArray<NodeFS.Dirent>;
    try {
      subEntries = await NodeFSP.readdir(childPath, { withFileTypes: true });
    } catch {
      error = true;
      continue;
    }

    for (const sessionEntry of subEntries) {
      if (!sessionEntry.isDirectory()) continue;
      const sessionDirPath = NodePath.join(childPath, sessionEntry.name);
      if (seenDirs.has(sessionDirPath)) continue;
      seenDirs.add(sessionDirPath);
      targets.push({
        sessionDirPath,
        fallbackSessionId: sessionEntry.name,
      });
    }
  }
  return { missing: false, error };
}

/**
 * Scans `<dshHome>/sessions` and `<dshHome>/dsh-session-archive` for DSH usage records,
 * skipping files older than `sinceMs` and persisting `(filePath, mtimeMs, size)` cache entries.
 */
export async function scanDshUsageFiles(
  input: ScanDshUsageInput,
): Promise<DshUsageScanFilesResult> {
  const sessionsDir = NodePath.join(input.dshHome, "sessions");
  const archiveDir = NodePath.join(input.dshHome, "dsh-session-archive");
  const sinceMs = input.sinceMs;
  const untilMs = input.untilMs;
  const resolvedCachePath =
    input.cachePath === null
      ? undefined
      : typeof input.cachePath === "string" && input.cachePath.trim().length > 0
        ? input.cachePath.trim()
        : resolveDefaultDshUsageCachePath();
  const effectiveCache: DshUsageFileCache | undefined =
    input.cache ?? (resolvedCachePath !== undefined ? makeDshUsageFileCache() : undefined);

  let diskCacheDirty = false;
  if (resolvedCachePath !== undefined && effectiveCache !== undefined) {
    let hydratedPaths = hydratedDiskCachePaths.get(effectiveCache);
    if (hydratedPaths === undefined) {
      hydratedPaths = new Set<string>();
      hydratedDiskCachePaths.set(effectiveCache, hydratedPaths);
    }
    const normalizedCachePath = NodePath.resolve(resolvedCachePath);
    if (!hydratedPaths.has(normalizedCachePath)) {
      hydratedPaths.add(normalizedCachePath);
      const loaded = await loadPersistedDshUsageCacheAsync(resolvedCachePath);
      if (loaded.valid) {
        for (const entry of loaded.entries) {
          if (!effectiveCache.has(entry.filePath)) {
            effectiveCache.set(entry.filePath, {
              mtimeMs: entry.mtimeMs,
              size: entry.size,
              records: entry.records,
            });
          }
        }
      } else {
        // Missing or corrupt disk cache: fall back cleanly to full scan and rewrite valid cache.
        diskCacheDirty = true;
      }
    }
  }

  const sessionTargets: Array<DshSessionScanTarget> = [];
  const seenDirs = new Set<string>();
  const liveScan = await collectDshSessionTargets(sessionsDir, sessionTargets, seenDirs);
  const archiveScan = await collectDshSessionTargets(archiveDir, sessionTargets, seenDirs);
  if (liveScan.missing && archiveScan.missing) {
    return { sessionsDir, missing: true, error: false, files: [] };
  }
  const error = liveScan.error || archiveScan.error;

  const results: Array<DshUsageScannedFile | undefined> = Array.from({
    length: sessionTargets.length,
  });
  const queue = sessionTargets.entries();
  const worker = async (): Promise<void> => {
    for (const [index, target] of queue) {
      const bestMatch =
        target.preMatched ?? (await findBestSessionFileInDirAsync(target.sessionDirPath));
      if (bestMatch === undefined) continue;
      const { filePath: bestFile, stat } = bestMatch;
      if (sinceMs !== undefined && stat.mtimeMs < sinceMs) {
        continue;
      }

      const cached = effectiveCache?.get(bestFile);
      let allFileRecords: ReadonlyArray<UsageRecord>;
      if (cached !== undefined && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        allFileRecords = cached.records;
      } else {
        allFileRecords = await parseDshUsageFileRecordsAsync(bestFile, target.fallbackSessionId);
        effectiveCache?.set(bestFile, {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          records: allFileRecords,
        });
        diskCacheDirty = true;
      }

      const filtered =
        sinceMs === undefined && untilMs === undefined
          ? allFileRecords
          : allFileRecords.filter(
              (record) =>
                (sinceMs === undefined || record.timestampMs >= sinceMs) &&
                (untilMs === undefined || record.timestampMs <= untilMs),
            );

      results[index] = { path: bestFile, records: filtered };
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(DSH_SCAN_CONCURRENCY, sessionTargets.length) }, worker),
  );

  if (resolvedCachePath !== undefined && effectiveCache !== undefined && diskCacheDirty) {
    await savePersistedDshUsageCacheAsync(resolvedCachePath, effectiveCache);
  }

  return {
    sessionsDir,
    missing: false,
    error,
    files: results.filter((entry): entry is DshUsageScannedFile => entry !== undefined),
  };
}

/**
 * Reads all granular `UsageRecord` entries for a single DSH session file (used by
 * `NativeSessionCleanupService` to flush step-level usage into `UsageLedgerStore`
 * immediately before deleting the local session directory).
 */
export async function readDshSingleSessionUsageRecordsAsync(
  dshHome: string,
  sessionId: string,
  cwd?: string,
): Promise<
  { readonly filePath: string; readonly records: ReadonlyArray<UsageRecord> } | undefined
> {
  const filePath = findDshSessionFile(dshHome, sessionId, cwd);
  if (filePath === undefined) return undefined;
  const records = await parseDshUsageFileRecordsAsync(filePath, sessionId.trim());
  return { filePath, records };
}

/**
 * Asynchronously scans all `<dshHome>/sessions/**\/session*.jsonl(.zstd)?` logs and returns
 * flattened `UsageRecord[]` entries with `provider: "dsh"`.
 */
export async function scanDshUsageRecords(
  input: ScanDshUsageInput,
): Promise<ReadonlyArray<UsageRecord>> {
  return (await scanDshUsageFiles(input)).files.flatMap((file) => file.records);
}
