import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, win32 } from "node:path";
import type { NeroNetStatusProbe, QqAccountMismatchInfo, QqRuntimeMode } from "./types.js";
import { buildWslWorkdirGuardLines } from "./wslExec.js";

export const NERONET_FIXED_STATUS_PORT = 5100;

export interface WinLocalLaunchSpec {
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly statusPort: number;
  readonly wsPort: number;
}

export interface WinIsolatedSandboxSpec {
  readonly instanceRoot: string;
  readonly userProfileDir: string;
  readonly appDataDir: string;
  readonly localAppDataDir: string;
  readonly tempDir: string;
  readonly neronetHomeDir: string;
  readonly qqExecutable: string;
  readonly excludedPersonalPids: readonly number[];
  readonly env: Record<string, string>;
  readonly statusPort: number;
  readonly wsPort: number;
  readonly httpPort: number;
  readonly webUiPort: number;
}

export interface BoundUinReadResult {
  readonly boundUin: string | null;
  readonly bindingFilePath: string | null;
}

export interface AccountMismatchSignal {
  readonly matched: boolean;
  readonly boundUin: string | null;
  readonly detectedUin: string | null;
  readonly rawMessage: string;
}

export interface AccountBindingBackupResult {
  readonly backedUp: boolean;
  readonly backupPath: string | null;
  readonly removedPath: string | null;
  readonly previousBoundUin: string | null;
}

function readEnvCaseInsensitive(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && typeof v === "string" && v.trim().length > 0) {
      return v;
    }
  }
  return undefined;
}

function extractWindowsDriveAndPath(targetDir: string): {
  readonly homeDrive: string;
  readonly homePath: string;
} {
  const match = /^([A-Za-z]:)([\\/].*)$/.exec(targetDir.trim());
  if (match) {
    return {
      homeDrive: match[1]!.toUpperCase(),
      homePath: match[2]!.replace(/\//g, "\\"),
    };
  }
  return {
    homeDrive: "C:",
    homePath: targetDir.startsWith("\\")
      ? targetDir
      : `\\${targetDir.replace(/^\/+/, "").replace(/\//g, "\\")}`,
  };
}

/** 当 NeroNet 已内嵌 `node.exe` 或 `execPath` 为 Electron 宿主程序时返回 `undefined`。 */
export function resolveWinNodePathForNeroNet(
  neronetWinDir: string,
  execPath: string = process.execPath,
): string | undefined {
  if (existsSync(join(neronetWinDir, "node.exe"))) {
    return undefined;
  }
  const base = win32.basename(execPath).toLowerCase();
  if (base === "node.exe" || base === "node") {
    return execPath;
  }
  return undefined;
}

function resolveMaybeWinPath(targetPath: string): string {
  return /^(?:[A-Za-z]:[\\/]|\\\\)/.test(targetPath)
    ? win32.resolve(targetPath)
    : resolve(targetPath);
}

function dirnameMaybeWinPath(targetPath: string): string {
  return /^(?:[A-Za-z]:[\\/]|\\\\)/.test(targetPath)
    ? win32.dirname(targetPath)
    : dirname(targetPath);
}

export function buildWinIsolatedDeploymentProfile(options: {
  qqExecutable: string;
  neronetWinDir: string;
  neronetHomeDir: string;
}): Record<string, unknown> {
  return {
    schema: 1,
    mode: "portable",
    allowedComputerName: null,
    qqExecutable: resolveMaybeWinPath(options.qqExecutable),
    installRoot: dirnameMaybeWinPath(resolveMaybeWinPath(options.neronetWinDir)),
    homeRoot: dirnameMaybeWinPath(resolveMaybeWinPath(options.neronetHomeDir)),
    managementHosts: ["127.0.0.1", "::1", "localhost"],
  };
}

export function buildWinStopNeroNetArgs(options: {
  neronetWinDir: string;
  homeDirectory?: string | null;
}): string[] {
  const scriptPath = join(options.neronetWinDir, "scripts", "Stop-NeroNet.ps1");
  const args: string[] = [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    scriptPath,
  ];
  if (options.homeDirectory && options.homeDirectory.trim().length > 0) {
    args.push("-HomeDirectory", options.homeDirectory.trim());
  }
  return args;
}

export function buildWinLocalLaunchSpec(options: {
  neronetWinDir: string;
  nodeExecutable?: string;
  botPid?: number | null;
  adminPid?: number | null;
  deploymentProfile?: string | null;
  homeDirectory?: string | null;
  statusPort?: number;
  wsPort?: number;
}): WinLocalLaunchSpec {
  const scriptPath = join(options.neronetWinDir, "scripts", "Start-NeroNet.ps1");
  const args: string[] = [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    scriptPath,
    "-WaitSeconds",
    "5",
  ];
  if (options.nodeExecutable && options.nodeExecutable.trim().length > 0) {
    args.push("-NodePath", options.nodeExecutable.trim());
  }
  if (
    options.deploymentProfile &&
    options.deploymentProfile.trim().length > 0 &&
    options.homeDirectory &&
    options.homeDirectory.trim().length > 0
  ) {
    args.push(
      "-DeploymentProfile",
      options.deploymentProfile.trim(),
      "-HomeDirectory",
      options.homeDirectory.trim(),
    );
  }
  if (
    typeof options.botPid === "number" &&
    Number.isInteger(options.botPid) &&
    options.botPid > 0
  ) {
    args.push("-BotPid", String(options.botPid));
  }
  if (
    typeof options.adminPid === "number" &&
    Number.isInteger(options.adminPid) &&
    options.adminPid > 0 &&
    options.adminPid !== options.botPid
  ) {
    args.push("-AdminPid", String(options.adminPid));
  }
  return {
    executable: "powershell.exe",
    args,
    cwd: options.neronetWinDir,
    statusPort: options.statusPort ?? NERONET_FIXED_STATUS_PORT,
    wsPort: options.wsPort ?? 3001,
  };
}

const SANDBOX_OVERRIDDEN_ENV_KEYS = new Set([
  "systemroot",
  "windir",
  "homedrive",
  "homepath",
  "userprofile",
  "home",
  "appdata",
  "localappdata",
  "temp",
  "tmp",
  "prismux_qq_isolated",
]);

/**
 * 构建 Windows 独立沙箱实例（win-isolated）目录与加固环境变量。
 * 显式透传 SystemRoot / WINDIR / HOMEDRIVE / HOMEPATH / USERPROFILE / APPDATA / LOCALAPPDATA / TEMP / TMP，
 * 并规范指向沙箱 `profile\AppData\Roaming` 与 `profile\AppData\Local`，根治 Electron/NTQQ `Failed to get 'appData' path`。
 */
export function buildWinIsolatedSandboxSpec(options: {
  pluginRuntimeDataDir: string;
  qqExecutable: string;
  excludedPersonalPids: readonly number[];
  baseEnv?: NodeJS.ProcessEnv;
  statusPort?: number;
  wsPort?: number;
  httpPort?: number;
  webUiPort?: number;
}): WinIsolatedSandboxSpec {
  const instanceRoot = resolve(options.pluginRuntimeDataDir, "instances", "win-isolated");
  const userProfileDir = resolve(instanceRoot, "profile");
  const appDataDir = resolve(userProfileDir, "AppData", "Roaming");
  const localAppDataDir = resolve(userProfileDir, "AppData", "Local");
  const tempDir = resolve(instanceRoot, "temp");
  const neronetHomeDir = resolve(instanceRoot, "neronet-data");
  const baseEnv = options.baseEnv ?? process.env;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value === "string" && !SANDBOX_OVERRIDDEN_ENV_KEYS.has(key.toLowerCase())) {
      env[key] = value;
    }
  }

  const systemRoot =
    readEnvCaseInsensitive(baseEnv, "SystemRoot") ??
    readEnvCaseInsensitive(baseEnv, "WINDIR") ??
    readEnvCaseInsensitive(process.env, "SystemRoot") ??
    "C:\\Windows";
  const windir =
    readEnvCaseInsensitive(baseEnv, "WINDIR") ??
    readEnvCaseInsensitive(baseEnv, "SystemRoot") ??
    systemRoot;
  const { homeDrive, homePath } = extractWindowsDriveAndPath(userProfileDir);

  env["SystemRoot"] = systemRoot;
  env["WINDIR"] = windir;
  env["HOMEDRIVE"] = homeDrive;
  env["HOMEPATH"] = homePath;
  env["USERPROFILE"] = userProfileDir;
  env["HOME"] = userProfileDir;
  env["APPDATA"] = appDataDir;
  env["LOCALAPPDATA"] = localAppDataDir;
  env["TEMP"] = tempDir;
  env["TMP"] = tempDir;
  env["PRISMUX_QQ_ISOLATED"] = "1";

  return {
    instanceRoot,
    userProfileDir,
    appDataDir,
    localAppDataDir,
    tempDir,
    neronetHomeDir,
    qqExecutable: options.qqExecutable,
    excludedPersonalPids: [...new Set(options.excludedPersonalPids.filter((p) => p > 0))],
    env,
    statusPort: options.statusPort ?? NERONET_FIXED_STATUS_PORT,
    wsPort: options.wsPort ?? 3011,
    httpPort: options.httpPort ?? 3010,
    webUiPort: options.webUiPort ?? 5109,
  };
}

/**
 * 启动隔离 NTQQ 前预创建全部沙箱目录（包含 `AppData\Roaming` 与 `AppData\Local`），
 * 防止 Electron/Chromium 无法解析 AppData 已知文件夹。
 */
export function ensureWinIsolatedSandboxDirs(spec: WinIsolatedSandboxSpec): void {
  mkdirSync(spec.instanceRoot, { recursive: true });
  mkdirSync(spec.userProfileDir, { recursive: true });
  mkdirSync(spec.appDataDir, { recursive: true });
  mkdirSync(spec.localAppDataDir, { recursive: true });
  mkdirSync(spec.tempDir, { recursive: true });
  mkdirSync(spec.neronetHomeDir, { recursive: true });
  mkdirSync(join(spec.neronetHomeDir, "data"), { recursive: true });
}

function normalizeUinValue(raw: unknown): string | null {
  if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) {
    return String(raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d{5,15}$/.test(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

/**
 * 解析 NeroNet `/status?format=json` 响应，保留 `startupRejected` / `NERONET_ACCOUNT_MISMATCH` 诊断字段。
 */
export function parseNeroNetStatusProbePayload(
  statusCode: number,
  rawBody: string,
): NeroNetStatusProbe {
  try {
    const parsed = JSON.parse(rawBody) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("non-object-status");
    }
    const rec = parsed as Record<string, unknown>;
    const errObj =
      rec["error"] && typeof rec["error"] === "object" && !Array.isArray(rec["error"])
        ? (rec["error"] as Record<string, unknown>)
        : null;
    const state =
      typeof rec["state"] === "string" ? rec["state"] : statusCode === 200 ? "ready" : "not_ready";
    const reason =
      typeof rec["reason"] === "string"
        ? rec["reason"]
        : typeof errObj?.["reason"] === "string"
          ? errObj["reason"]
          : null;
    const errorCode =
      typeof rec["code"] === "string"
        ? rec["code"]
        : typeof rec["errorCode"] === "string"
          ? rec["errorCode"]
          : typeof errObj?.["code"] === "string"
            ? errObj["code"]
            : typeof rec["error"] === "string"
              ? rec["error"]
              : null;
    const rawMessage =
      typeof rec["message"] === "string"
        ? rec["message"]
        : typeof errObj?.["message"] === "string"
          ? errObj["message"]
          : null;
    const startupRejected =
      rec["startupRejected"] === true ||
      rec["startup_rejected"] === true ||
      errObj?.["startupRejected"] === true ||
      /startup[-_]?rejected/i.test(state);
    const waitingForLogin = rec["waitingForLogin"] === true;
    const selfIdRaw = rec["selfId"] ?? rec["uin"] ?? rec["botUin"];
    const selfId =
      typeof selfIdRaw === "string" || typeof selfIdRaw === "number"
        ? String(selfIdRaw).trim() || null
        : null;
    const boundUin = normalizeUinValue(
      rec["boundUin"] ??
        rec["expectedUin"] ??
        rec["bindingUin"] ??
        errObj?.["boundUin"] ??
        errObj?.["expectedUin"],
    );
    const detectedUin = normalizeUinValue(
      rec["detectedUin"] ??
        rec["actualUin"] ??
        rec["currentUin"] ??
        rec["loginUin"] ??
        errObj?.["detectedUin"] ??
        errObj?.["actualUin"],
    );
    const combinedText = `${state} ${reason ?? ""} ${errorCode ?? ""} ${rawMessage ?? ""}`;
    const hasMismatchFlag =
      startupRejected || /NERONET_ACCOUNT_MISMATCH|account[-_ ]?mismatch/i.test(combinedText);

    return {
      reachable: statusCode > 0,
      ready: statusCode === 200 && !waitingForLogin && !hasMismatchFlag,
      waitingForLogin: waitingForLogin && !hasMismatchFlag,
      state,
      reason,
      selfId,
      rawStatusCode: statusCode > 0 ? statusCode : null,
      ...(startupRejected ? { startupRejected: true } : {}),
      ...(errorCode ? { errorCode } : {}),
      ...(detectedUin ? { detectedUin } : {}),
      ...(boundUin ? { boundUin } : {}),
      ...(rawMessage ? { rawMessage } : {}),
    };
  } catch {
    return {
      reachable: statusCode > 0,
      ready: statusCode === 200 && !/<html|<!doctype/i.test(rawBody),
      waitingForLogin: false,
      state: statusCode === 200 ? "ready" : `http_${statusCode}`,
      reason: null,
      selfId: null,
      rawStatusCode: statusCode > 0 ? statusCode : null,
    };
  }
}

function getAccountBindingCandidates(dataDir: string): string[] {
  const root = resolve(dataDir);
  const direct = join(root, "account-binding.json");
  const nested = join(root, "data", "account-binding.json");
  if (basename(root).toLowerCase() === "data") {
    return [direct];
  }
  return [nested, direct];
}

/**
 * 从当前运行模式生效的数据目录读取 `account-binding.json`（兼容 `<dir>/data/account-binding.json` 与 `<dir>/account-binding.json`）。
 */
export function readBoundUinFromDataDir(dataDir: string | null | undefined): BoundUinReadResult {
  if (!dataDir || dataDir.trim().length === 0) {
    return { boundUin: null, bindingFilePath: null };
  }
  for (const candidate of getAccountBindingCandidates(dataDir)) {
    try {
      if (!existsSync(candidate)) continue;
      const stat = lstatSync(candidate);
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      const parsed = JSON.parse(readFileSync(candidate, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const rec = parsed as Record<string, unknown>;
      const uin = normalizeUinValue(
        rec["uin"] ?? rec["boundUin"] ?? rec["botUin"] ?? rec["selfId"] ?? rec["account"],
      );
      if (uin) {
        return { boundUin: uin, bindingFilePath: candidate };
      }
      return { boundUin: null, bindingFilePath: candidate };
    } catch {
      // 忽略损坏或不可读文件，继续尝试下一个候选
    }
  }
  return { boundUin: null, bindingFilePath: null };
}

function extractUinsFromText(text: string): {
  boundUin: string | null;
  detectedUin: string | null;
} {
  let boundUin: string | null = null;
  let detectedUin: string | null = null;

  // 尝试提取嵌入的 JSON 片段
  const jsonStart = text.indexOf("{");
  const jsonEnd = text.lastIndexOf("}");
  if (jsonStart >= 0 && jsonEnd > jsonStart) {
    try {
      const parsed = JSON.parse(text.slice(jsonStart, jsonEnd + 1)) as Record<string, unknown>;
      boundUin = normalizeUinValue(
        parsed["boundUin"] ?? parsed["expectedUin"] ?? parsed["bindingUin"],
      );
      detectedUin = normalizeUinValue(
        parsed["detectedUin"] ??
          parsed["actualUin"] ??
          parsed["currentUin"] ??
          parsed["loginUin"] ??
          parsed["selfId"],
      );
    } catch {
      // 非完整 JSON，继续用正则提取
    }
  }

  if (!boundUin) {
    const m =
      /(?:boundUin|expectedUin|bindingUin|bound|expected|已绑定(?:账号|QQ)?|绑定(?:账号|QQ)?)\s*[:=：]?\s*["']?(\d{5,15})["']?/i.exec(
        text,
      );
    if (m?.[1]) boundUin = m[1];
  }
  if (!detectedUin) {
    const m =
      /(?:detectedUin|actualUin|currentUin|loginUin|detected|actual|loggedIn|当前登录(?:账号|QQ)?|检测到(?:账号|QQ)?|登录(?:账号|QQ)?)\s*[:=：]?\s*["']?(\d{5,15})["']?/i.exec(
        text,
      );
    if (m?.[1]) detectedUin = m[1];
  }
  return { boundUin, detectedUin };
}

/**
 * 实时识别 NeroNet 日志中的账号错配错误信号（`NERONET_ACCOUNT_MISMATCH` / `account-mismatch` / `startupRejected`）。
 */
export function detectAccountMismatchInLogLine(line: string): AccountMismatchSignal | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const isDirectMismatch = /NERONET_ACCOUNT_MISMATCH|account[-_ ]?mismatch/i.test(trimmed);
  const isStartupRejected =
    /startup[-_]?rejected/i.test(trimmed) && !/startupRejected\s*[:=]\s*false/i.test(trimmed);
  if (!isDirectMismatch && !isStartupRejected) {
    return null;
  }
  const { boundUin, detectedUin } = extractUinsFromText(trimmed);
  return {
    matched: true,
    boundUin,
    detectedUin,
    rawMessage: trimmed,
  };
}

/**
 * 实时识别 `/status` 探针结果中的账号错配或启动拒绝信号。
 */
export function detectAccountMismatchInStatusProbe(
  probe: NeroNetStatusProbe | null | undefined,
): AccountMismatchSignal | null {
  if (!probe || !probe.reachable) return null;
  const combined = `${probe.state} ${probe.reason ?? ""} ${probe.errorCode ?? ""} ${probe.rawMessage ?? ""}`;
  const isMismatch =
    probe.startupRejected === true ||
    /NERONET_ACCOUNT_MISMATCH|account[-_ ]?mismatch|startup[-_]?rejected/i.test(combined);
  if (!isMismatch) {
    return null;
  }
  const fromText = extractUinsFromText(combined);
  const boundUin = probe.boundUin ?? fromText.boundUin ?? null;
  const detectedUin =
    probe.detectedUin ??
    fromText.detectedUin ??
    (probe.selfId && probe.selfId !== boundUin ? probe.selfId : null);
  return {
    matched: true,
    boundUin,
    detectedUin,
    rawMessage: probe.rawMessage ?? probe.reason ?? probe.errorCode ?? probe.state,
  };
}

export function buildAccountMismatchInfo(input: {
  readonly mode: QqRuntimeMode;
  readonly dataDir: string | null;
  readonly boundUin?: string | null;
  readonly detectedUin?: string | null;
  readonly rawMessage?: string | null;
  readonly detectedAt?: string;
}): QqAccountMismatchInfo {
  const diskBinding =
    input.mode !== "wsl-linux" && input.dataDir ? readBoundUinFromDataDir(input.dataDir) : null;
  const boundUin = input.boundUin ?? diskBinding?.boundUin ?? null;
  const detectedUin = input.detectedUin ?? null;
  const parts: string[] = [
    "检测到 QQ 账号错配（NERONET_ACCOUNT_MISMATCH），已拒绝接入以防止误绑个人主号。",
  ];
  if (boundUin && detectedUin) {
    parts.push(`当前数据目录已绑定机器人号 ${boundUin}，但检测到登录账号为 ${detectedUin}。`);
  } else if (boundUin) {
    parts.push(`当前数据目录已绑定机器人号 ${boundUin}，与当前登录 QQ 不一致。`);
  } else if (detectedUin) {
    parts.push(`检测到当前登录账号 ${detectedUin} 与历史绑定账号不一致。`);
  }
  parts.push("请确认登录专用小号，或点击顶部「更换机器人账号」安全解绑后重新扫码。");

  return {
    detected: true,
    boundUin,
    detectedUin,
    dataDir: input.dataDir,
    mode: input.mode,
    message: parts.join(""),
    detectedAt: input.detectedAt ?? new Date().toISOString(),
  };
}

function isStrictlyInsideDir(rootDir: string, targetPath: string): boolean {
  const rel = relative(resolve(rootDir), resolve(targetPath));
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * 仅备份并移除当前生效 NeroNet 数据目录下的 `account-binding.json` -> `account-binding.json.bak.<ts>`。
 * 严禁触碰任何桌面 QQ 用户数据或 `onebot-config.json`（`ownerQqId` 主人白名单）。
 */
export function backupAndRemoveAccountBindingFile(
  dataDir: string,
  nowTs: number = Date.now(),
): AccountBindingBackupResult {
  const root = resolve(dataDir);
  const ts = Math.floor(nowTs);
  for (const candidate of getAccountBindingCandidates(root)) {
    if (!isStrictlyInsideDir(root, candidate)) {
      continue;
    }
    if (!existsSync(candidate)) {
      continue;
    }
    const stat = lstatSync(candidate);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      continue;
    }
    if (basename(candidate) !== "account-binding.json") {
      continue;
    }
    let previousBoundUin: string | null = null;
    try {
      const parsed = JSON.parse(readFileSync(candidate, "utf8")) as Record<string, unknown>;
      previousBoundUin = normalizeUinValue(
        parsed["uin"] ?? parsed["boundUin"] ?? parsed["botUin"] ?? parsed["selfId"],
      );
    } catch {
      // 保留备份即使文件内容损坏
    }
    const backupPath = `${candidate}.bak.${ts}`;
    renameSync(candidate, backupPath);
    return {
      backedUp: true,
      backupPath,
      removedPath: candidate,
      previousBoundUin,
    };
  }
  return {
    backedUp: false,
    backupPath: null,
    removedPath: null,
    previousBoundUin: null,
  };
}

/**
 * 生成安全的 WSL 解绑脚本：仅将 `${WORKDIR:?}/neronet/data/account-binding.json` 备份为 `.bak.<ts>` 并移除原文件。
 */
export function buildWslRebindAccountBindingScript(nowTs: number = Date.now()): string {
  const ts = Math.floor(nowTs);
  return [
    ...buildWslWorkdirGuardLines(),
    `BIND_FILE="\${WORKDIR:?}/neronet/data/account-binding.json"`,
    `BACKUP_FILE="\${BIND_FILE}.bak.${ts}"`,
    `if [ -f "$BIND_FILE" ] && [ ! -L "$BIND_FILE" ]; then`,
    `  PREV_UIN=$(grep -oE '"uin"[[:space:]]*:[[:space:]]*"?[0-9]{5,15}"?' "$BIND_FILE" 2>/dev/null | grep -oE '[0-9]{5,15}' | head -n 1 || true)`,
    `  mv "$BIND_FILE" "$BACKUP_FILE"`,
    `  printf 'BACKED_UP|%s|%s\\n' "$BACKUP_FILE" "$PREV_UIN"`,
    `else`,
    `  printf 'NOT_FOUND||\\n'`,
    `fi`,
  ].join("\n");
}
