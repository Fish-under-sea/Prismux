import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import {
  DEFAULT_EXTRACT_TIMEOUT_MS,
  FORBIDDEN_FILENAME_CHARS_RE,
  TRAILING_DOT_OR_SPACE_RE,
  WINDOWS_RESERVED_FILENAME_RE,
  decodeProcessOutputSafely,
} from "./updaterTypes.js";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

export function isSafeSevenZipExecutablePath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || trimmed.includes("\0") || !NodePath.isAbsolute(trimmed)) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  if (lower.endsWith(".cmd") || lower.endsWith(".bat")) {
    return false;
  }
  if (NodeProcess.platform === "win32" && !lower.endsWith(".exe")) {
    return false;
  }
  return true;
}

/** 构造已剥离 `ELECTRON_RUN_AS_NODE` 的子进程环境变量，防止在 Electron 宿主下触发异常运行模式。 */
export function createSanitized7zEnv(
  baseEnv: NodeJS.ProcessEnv = NodeProcess.env,
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (key.toUpperCase() === "ELECTRON_RUN_AS_NODE" || value === undefined) {
      continue;
    }
    sanitized[key] = value;
  }
  return sanitized;
}

function collectBundled7zaCandidates(): string[] {
  const candidates: string[] = [];
  const procResourcesPath = (NodeProcess as typeof NodeProcess & { resourcesPath?: string })
    .resourcesPath;
  const exeName = NodeProcess.platform === "win32" ? "7za.exe" : "7za";
  if (typeof procResourcesPath === "string" && procResourcesPath.trim().length > 0) {
    candidates.push(NodePath.join(procResourcesPath, "tools", exeName));
  }

  const execDir = NodePath.dirname(NodeProcess.execPath);
  candidates.push(NodePath.join(execDir, "resources", "tools", exeName));

  let cursor = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 6; depth += 1) {
    candidates.push(NodePath.join(cursor, "resources", "tools", exeName));
    const parent = NodePath.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }
  return candidates;
}

function isRegularFileSync(filePath: string): boolean {
  try {
    return NodeFS.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

async function isRegularFileAsync(filePath: string): Promise<boolean> {
  try {
    return (await NodeFSP.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

/**
 * 同步定位受信任的 `7za.exe`（为既有外部测试保留同步签名）。
 * 仅信任显式绝对路径（`explicitPath` / `PRISMUX_7ZA_PATH`）与随包 `resources/tools/7za.exe`，绝不扫描 `PATH`。
 */
export function resolve7zaBinary(explicitPath?: string): string | null {
  if (explicitPath !== undefined && explicitPath.trim().length > 0) {
    const trimmed = explicitPath.trim();
    if (!isSafeSevenZipExecutablePath(trimmed)) {
      return null;
    }
    const resolvedExplicit = NodePath.resolve(trimmed);
    return isRegularFileSync(resolvedExplicit) ? resolvedExplicit : null;
  }

  const envPath = NodeProcess.env["PRISMUX_7ZA_PATH"]?.trim();
  if (envPath && envPath.length > 0) {
    if (!isSafeSevenZipExecutablePath(envPath)) {
      return null;
    }
    const resolvedEnv = NodePath.resolve(envPath);
    return isRegularFileSync(resolvedEnv) ? resolvedEnv : null;
  }

  for (const candidate of collectBundled7zaCandidates()) {
    if (!isSafeSevenZipExecutablePath(candidate)) {
      continue;
    }
    if (isRegularFileSync(candidate)) {
      return candidate;
    }
  }

  return null;
}

/**
 * 异步定位受信任的 `7za.exe` 可执行文件，使用 `fs/promises.stat` 避免阻塞事件循环。
 * 与同步 `resolve7zaBinary` 保持完全一致的安全校验与候选路径顺序。
 */
export async function resolve7zaBinaryAsync(explicitPath?: string): Promise<string | null> {
  if (explicitPath !== undefined && explicitPath.trim().length > 0) {
    const trimmed = explicitPath.trim();
    if (!isSafeSevenZipExecutablePath(trimmed)) {
      return null;
    }
    const resolvedExplicit = NodePath.resolve(trimmed);
    return (await isRegularFileAsync(resolvedExplicit)) ? resolvedExplicit : null;
  }

  const envPath = NodeProcess.env["PRISMUX_7ZA_PATH"]?.trim();
  if (envPath && envPath.length > 0) {
    if (!isSafeSevenZipExecutablePath(envPath)) {
      return null;
    }
    const resolvedEnv = NodePath.resolve(envPath);
    return (await isRegularFileAsync(resolvedEnv)) ? resolvedEnv : null;
  }

  for (const candidate of collectBundled7zaCandidates()) {
    if (!isSafeSevenZipExecutablePath(candidate)) {
      continue;
    }
    if (await isRegularFileAsync(candidate)) {
      return candidate;
    }
  }

  return null;
}

/**
 * 解析并严格校验 `7za l -slt <archive>` 输出：
 * 仅允许包含单个扁平 `.exe` 普通文件，严禁 `..`、绝对路径、子目录/多文件、符号链接/硬链接/重解析点、
 * Windows 保留设备名及 NTFS ADS 冒号。
 */
export function parseAndValidate7zSltListing(stdout: string): { entryPath: string } {
  const normalized = stdout.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const sepIdx = lines.findIndex((line) => line.trim() === "----------");
  if (sepIdx === -1) {
    throw new Error("7-Zip -slt listing output is missing the entry separator (----------).");
  }

  const entries: Array<Map<string, string>> = [];
  let current = new Map<string, string>();
  const flushCurrent = () => {
    if (current.size > 0) {
      entries.push(current);
      current = new Map<string, string>();
    }
  };

  for (let i = sepIdx + 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.trim().length === 0) {
      flushCurrent();
      continue;
    }
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    const key = line.slice(0, eqIdx).trim().toLowerCase();
    const value = line.slice(eqIdx + 1).trim();
    if (key === "path" && current.has("path")) {
      flushCurrent();
    }
    current.set(key, value);
  }
  flushCurrent();

  const pathEntries = entries.filter((entry) => entry.has("path"));
  if (pathEntries.length !== 1) {
    throw new Error(
      `Split 7z archive must contain exactly 1 flat .exe entry, found ${pathEntries.length}.`,
    );
  }

  const entry = pathEntries[0]!;
  const entryPath = entry.get("path") ?? "";
  if (entryPath.length === 0) {
    throw new Error("Split 7z archive entry has an empty Path.");
  }

  if (entry.get("folder") === "+") {
    throw new Error(`Split 7z archive entry "${entryPath}" must not be a directory.`);
  }
  if (entry.get("encrypted") === "+") {
    throw new Error(`Split 7z archive entry "${entryPath}" must not be encrypted.`);
  }
  if (
    (entry.get("symbolic link") ?? "").length > 0 ||
    (entry.get("hard link") ?? "").length > 0 ||
    (entry.get("alternate streams") ?? "").length > 0
  ) {
    throw new Error(
      `Split 7z archive entry "${entryPath}" contains forbidden symlink, hardlink, or alternate stream.`,
    );
  }

  const attrs = entry.get("attributes") ?? "";
  const mode = entry.get("mode") ?? "";
  const attrTokens = attrs.split(/\s+/).filter(Boolean);
  for (const token of attrTokens) {
    if (
      token.startsWith("-") ||
      token.startsWith("d") ||
      token.startsWith("l") ||
      token.startsWith("b") ||
      token.startsWith("c") ||
      token.startsWith("p")
    ) {
      if (/^[dlbcp]/i.test(token)) {
        throw new Error(
          `Split 7z archive entry "${entryPath}" has forbidden POSIX file type attributes "${attrs}".`,
        );
      }
    } else if (/[DL]/i.test(token)) {
      throw new Error(
        `Split 7z archive entry "${entryPath}" has forbidden Windows attributes "${attrs}".`,
      );
    }
  }
  if (mode.length > 0 && /^[dlbcp]/i.test(mode)) {
    throw new Error(`Split 7z archive entry "${entryPath}" has forbidden mode "${mode}".`);
  }

  if (
    entryPath.includes("/") ||
    entryPath.includes("\\") ||
    entryPath.includes("..") ||
    entryPath.includes("\0") ||
    NodePath.isAbsolute(entryPath) ||
    FORBIDDEN_FILENAME_CHARS_RE.test(entryPath) ||
    TRAILING_DOT_OR_SPACE_RE.test(entryPath) ||
    WINDOWS_RESERVED_FILENAME_RE.test(entryPath)
  ) {
    throw new Error(
      `Split 7z archive entry path "${entryPath}" is unsafe (must be a single flat filename).`,
    );
  }

  if (!entryPath.toLowerCase().endsWith(".exe")) {
    throw new Error(`Split 7z archive entry "${entryPath}" must be a .exe installer file.`);
  }

  return { entryPath };
}

/** 异步执行 `7za l -slt` 安全预检，使用受控超时、隐藏窗口与净化环境变量。 */
export async function inspect7zArchiveListingAsync(
  sevenZipExe: string,
  firstVolumePath: string,
  timeoutMs: number = DEFAULT_EXTRACT_TIMEOUT_MS,
): Promise<{ entryPath: string }> {
  const { stdout: sltRawStdout } = await execFileAsync(
    sevenZipExe,
    ["l", "-slt", firstVolumePath],
    {
      encoding: "buffer",
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      env: createSanitized7zEnv(),
    },
  );
  const sltStdout = decodeProcessOutputSafely(sltRawStdout);
  return parseAndValidate7zSltListing(sltStdout);
}

/** 异步执行 `7za x` 无损解压，使用受控超时、隐藏窗口与净化环境变量。 */
export async function extract7zArchiveAsync(
  sevenZipExe: string,
  firstVolumePath: string,
  extractDir: string,
  timeoutMs: number = DEFAULT_EXTRACT_TIMEOUT_MS,
): Promise<{ stdout: string; stderr: string }> {
  const { stdout: extractRawStdout, stderr: extractRawStderr } = await execFileAsync(
    sevenZipExe,
    ["x", "-y", `-o${extractDir}`, firstVolumePath],
    {
      encoding: "buffer",
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      env: createSanitized7zEnv(),
    },
  );
  return {
    stdout: decodeProcessOutputSafely(extractRawStdout),
    stderr: decodeProcessOutputSafely(extractRawStderr),
  };
}

export async function isStrictlyInsideDirAsync(
  candidatePath: string,
  rootDir: string,
): Promise<boolean> {
  const [realRoot, realCandidate] = await Promise.all([
    NodeFSP.realpath(rootDir),
    NodeFSP.realpath(candidatePath),
  ]);
  const rel = NodePath.relative(realRoot, realCandidate);
  return (
    rel !== "" &&
    !rel.startsWith("..") &&
    !NodePath.isAbsolute(rel) &&
    !rel.split(/[\\/]/).includes("..")
  );
}

export async function findExtractedExeFileAsync(
  extractDir: string,
  expectedExeName: string,
): Promise<string | null> {
  const direct = NodePath.join(extractDir, expectedExeName);
  if (await isRegularFileAsync(direct)) {
    if (!(await isStrictlyInsideDirAsync(direct, extractDir))) {
      throw new Error(`Extracted update path escaped isolation directory: ${direct}`);
    }
    return direct;
  }

  const expectedLower = expectedExeName.toLowerCase();
  const queue: Array<{ dir: string; depth: number }> = [{ dir: extractDir, depth: 0 }];
  let fallbackExe: string | null = null;

  while (queue.length > 0) {
    const current = queue.shift()!;
    const entries = await NodeFSP.readdir(current.dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = NodePath.join(current.dir, entry.name);
      if (entry.isDirectory() && current.depth < 2) {
        queue.push({ dir: full, depth: current.depth + 1 });
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      if (!(await isStrictlyInsideDirAsync(full, extractDir))) {
        continue;
      }
      const lower = entry.name.toLowerCase();
      if (lower === expectedLower) {
        return full;
      }
      if (lower.endsWith(".exe") && fallbackExe === null) {
        fallbackExe = full;
      }
    }
  }

  return fallbackExe;
}
