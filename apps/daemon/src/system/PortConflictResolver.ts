import { execFile } from "node:child_process";
import * as NodeNet from "node:net";
import { basename } from "node:path";
import process from "node:process";
import { promisify } from "node:util";
import {
  PortScannerService,
  type KillProtectionCheck,
  type ProcessMetadata,
  type RawListeningSocket,
} from "./PortScannerService.js";

const execFileAsync = promisify(execFile);

export type ManagedPortRole = "daemon" | "core-server";

export type PortOccupantClassification =
  | "stale-same-role"
  | "protected-prismux"
  | "system-protected"
  | "third-party";

export interface PortOccupantInfo {
  readonly pid: number;
  readonly processName: string;
  readonly executablePath?: string | null;
  readonly commandLine?: string | null;
  readonly parentPid?: number | null;
  readonly classification: PortOccupantClassification;
  readonly protectedReason?: string;
}

export interface PortConflictResolutionResult {
  readonly role: ManagedPortRole;
  readonly host: string;
  readonly requestedPort: number;
  readonly resolvedPort: number;
  readonly reassigned: boolean;
  readonly action: "bound-requested" | "reclaimed-stale" | "reassigned-fallback";
  readonly occupant: PortOccupantInfo | null;
  readonly message: string | null;
  readonly resolvedAt: number;
}

export interface ResolvePortConflictRequest {
  readonly role: ManagedPortRole;
  readonly host?: string;
  readonly requestedPort: number;
}

export interface PortConflictResolverOptions {
  readonly portScannerService?: PortScannerService;
  readonly maxProbeAttempts?: number;
  readonly gracefulStopWaitMs?: number;
  readonly pollIntervalMs?: number;
  readonly inspectTimeoutMs?: number;
  /** 可注入端口绑定探测函数，便于确定性单测。 */
  readonly probePortBindable?: (host: string, port: number) => Promise<boolean>;
  /** 可注入监听套接字扫描函数，便于确定性单测。 */
  readonly scanListeningSockets?: () => Promise<RawListeningSocket[]>;
  /** 可注入进程元信息查询函数，便于确定性单测。 */
  readonly inspectProcesses?: (pids: number[]) => Promise<Map<number, ProcessMetadata>>;
  /** 可注入进程优雅终止函数，便于确定性单测。 */
  readonly terminateProcess?: (pid: number, signal?: NodeJS.Signals | number) => Promise<void>;
  /** 可注入活跃进程树保护 PID 集合，默认自动包含当前进程/父进程与环境变量主进程。 */
  readonly getActiveTreePids?: () => readonly number[];
}

const DEFAULT_MAX_PROBE_ATTEMPTS = 64;
const DEFAULT_GRACEFUL_STOP_WAIT_MS = 1_800;
const DEFAULT_POLL_INTERVAL_MS = 120;
const DEFAULT_INSPECT_TIMEOUT_MS = 2_500;

const CRITICAL_OS_STEMS = new Set<string>([
  "system",
  "idle",
  "system idle process",
  "registry",
  "smss",
  "csrss",
  "wininit",
  "winlogon",
  "services",
  "lsass",
  "lsm",
  "svchost",
  "dwm",
  "fontdrvhost",
  "memory compression",
  "ntoskrnl",
  "secure system",
  "explorer",
  "init",
  "systemd",
  "launchd",
  "kernel_task",
]);

function normalizeStem(name: string): string {
  return basename(name.trim()).toLowerCase().replace(/\.exe$/i, "");
}

function normalizeHostForMatching(rawHost: string): string {
  const cleaned = rawHost.trim().replace(/^\[|\]$/g, "").toLowerCase();
  if (
    cleaned === "" ||
    cleaned === "0.0.0.0" ||
    cleaned === "::" ||
    cleaned === "*" ||
    cleaned === "::ffff:0.0.0.0"
  ) {
    return "*";
  }
  if (cleaned === "localhost" || cleaned === "::1" || cleaned === "::ffff:127.0.0.1") {
    return "127.0.0.1";
  }
  return cleaned;
}

function doesListeningAddressConflictWithHost(
  listeningAddress: string,
  targetHost: string
): boolean {
  const normalizedListen = normalizeHostForMatching(listeningAddress);
  const normalizedTarget = normalizeHostForMatching(targetHost);
  return (
    normalizedListen === "*" ||
    normalizedTarget === "*" ||
    normalizedListen === normalizedTarget
  );
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolvePromise) => {
    const timer = setTimeout(resolvePromise, ms);
    timer.unref?.();
  });
}

/**
 * 通过原生 TCP 绑定快速探测目标 `(host, port)` 是否处于可监听空闲状态。
 */
export function defaultProbePortBindable(host: string, port: number): Promise<boolean> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolvePromise) => {
    const probeServer = NodeNet.createServer();
    let settled = false;
    const finish = (available: boolean): void => {
      if (settled) return;
      settled = true;
      resolvePromise(available);
    };
    probeServer.once("error", () => {
      try {
        probeServer.close();
      } catch {
        // 忽略关闭异常
      }
      finish(false);
    });
    probeServer.once("listening", () => {
      probeServer.close(() => finish(true));
    });
    try {
      probeServer.listen({ host, port, exclusive: true });
    } catch {
      finish(false);
    }
  });
}

async function defaultInspectSpecificProcesses(
  pids: number[],
  timeoutMs: number
): Promise<Map<number, ProcessMetadata>> {
  const result = new Map<number, ProcessMetadata>();
  const uniquePids = [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid >= 0))];
  if (uniquePids.length === 0) {
    return result;
  }

  for (const pid of uniquePids) {
    if (pid === 0) {
      result.set(0, { pid: 0, processName: "System Idle Process" });
    } else if (pid === 4 && process.platform === "win32") {
      result.set(4, { pid: 4, processName: "System" });
    }
  }

  const queryPids = uniquePids.filter((pid) => pid > 4 || process.platform !== "win32");
  if (queryPids.length === 0) {
    return result;
  }

  if (process.platform === "win32") {
    const filterExpr = queryPids.map((pid) => `ProcessId=${pid}`).join(" OR ");
    const psScript = `Get-CimInstance Win32_Process -Filter "${filterExpr}" | Select-Object ProcessId,Name,ExecutablePath,CommandLine,ParentProcessId | ConvertTo-Json -Compress`;
    try {
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", psScript],
        {
          timeout: timeoutMs,
          windowsHide: true,
          maxBuffer: 4 * 1024 * 1024,
        }
      );
      const trimmed = stdout.trim();
      if (trimmed.length > 0) {
        const parsed = JSON.parse(trimmed) as unknown;
        const rows = Array.isArray(parsed) ? parsed : [parsed];
        for (const row of rows) {
          if (typeof row !== "object" || row === null) continue;
          const rec = row as Record<string, unknown>;
          const pid = typeof rec["ProcessId"] === "number" ? rec["ProcessId"] : -1;
          if (pid < 0) continue;
          result.set(pid, {
            pid,
            processName:
              typeof rec["Name"] === "string" && rec["Name"].length > 0
                ? rec["Name"]
                : `pid-${pid}`,
            executablePath:
              typeof rec["ExecutablePath"] === "string" ? rec["ExecutablePath"] : null,
            commandLine:
              typeof rec["CommandLine"] === "string" ? rec["CommandLine"] : null,
            parentPid:
              typeof rec["ParentProcessId"] === "number" ? rec["ParentProcessId"] : null,
          });
        }
      }
    } catch {
      // 查询失败时保留空集合，由调用方按保守策略处理（绝不误杀未知进程）
    }
    return result;
  }

  try {
    const { stdout } = await execFileAsync(
      "ps",
      ["-o", "pid=,ppid=,comm=,args=", "-p", queryPids.join(",")],
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }
    );
    for (const rawLine of stdout.split(/\r?\n/)) {
      const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(rawLine);
      if (!match) continue;
      const pid = Number.parseInt(match[1]!, 10);
      const parentPid = Number.parseInt(match[2]!, 10);
      result.set(pid, {
        pid,
        parentPid,
        processName: match[3]!,
        commandLine: match[4]?.trim() || null,
      });
    }
  } catch {
    // 保守降级
  }
  return result;
}

async function defaultGracefulTerminateProcess(
  pid: number,
  signal: NodeJS.Signals | number = "SIGTERM"
): Promise<void> {
  try {
    process.kill(pid, signal);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") {
      return;
    }
    throw error;
  }
}

function isPrismuxDaemonProcess(meta: ProcessMetadata): boolean {
  const stem = normalizeStem(meta.processName);
  const cmd = (meta.commandLine ?? "").toLowerCase().replaceAll("/", "\\");
  const exe = (meta.executablePath ?? "").toLowerCase().replaceAll("/", "\\");
  if (stem === "prismux-daemon") {
    return true;
  }
  if (
    cmd.includes("prismux-daemon") ||
    cmd.includes("apps\\daemon\\dist\\cli.js") ||
    cmd.includes("resources\\prismux-daemon\\cli.js") ||
    exe.includes("prismux-daemon")
  ) {
    return true;
  }
  return false;
}

function isPrismuxCoreServerProcess(meta: ProcessMetadata): boolean {
  const stem = normalizeStem(meta.processName);
  const cmd = (meta.commandLine ?? "").toLowerCase().replaceAll("/", "\\");
  const exe = (meta.executablePath ?? "").toLowerCase().replaceAll("/", "\\");
  if (stem === "prismux-server") {
    return true;
  }
  if (
    cmd.includes("prismux-server") ||
    cmd.includes("apps\\server\\dist\\bin.mjs") ||
    cmd.includes("resources\\server.asar") ||
    exe.includes("prismux-server")
  ) {
    return true;
  }
  return false;
}

function isAnyPrismuxProcess(meta: ProcessMetadata): boolean {
  const stem = normalizeStem(meta.processName);
  return (
    stem === "prismux" ||
    stem.startsWith("prismux-") ||
    isPrismuxDaemonProcess(meta) ||
    isPrismuxCoreServerProcess(meta)
  );
}

/**
 * 纯分类函数：结合 `PortScannerService.evaluateKillProtection` 与当前活跃进程树边界，
 * 精确区分：
 * - `system-protected`：PID <= 4 或系统关键进程（绝不终止）
 * - `protected-prismux`：当前活跃进程树（自身、父进程、主桌面进程、当前受管子进程）或异角色 Prismux 进程（绝不终止）
 * - `stale-same-role`：失联残留的同类 `prismux-daemon` / `prismux-server` 进程（允许尝试优雅终止并回收端口）
 * - `third-party`：第三方异类进程（绝不终止，自动向上探测空闲端口）
 */
export function classifyPortOccupant(input: {
  readonly role: ManagedPortRole;
  readonly pid: number;
  readonly meta: ProcessMetadata | null | undefined;
  readonly portScannerService: PortScannerService;
  readonly activeTreePids?: ReadonlySet<number>;
}): PortOccupantInfo {
  const { role, pid, meta, portScannerService, activeTreePids } = input;
  const processName =
    meta?.processName ??
    (pid === 0 ? "System Idle Process" : pid === 4 ? "System" : `pid-${pid}`);

  // 1. 复用 PortScannerService.evaluateKillProtection 静态防线（PID<=4 / self / parent / coreServerPid / PRISMUX_MAIN_PID）
  const staticProtection: KillProtectionCheck = portScannerService.evaluateKillProtection(
    pid,
    null
  );
  if (staticProtection.protected) {
    return {
      pid,
      processName,
      ...(meta?.executablePath !== undefined ? { executablePath: meta.executablePath } : {}),
      ...(meta?.commandLine !== undefined ? { commandLine: meta.commandLine } : {}),
      ...(meta?.parentPid !== undefined ? { parentPid: meta.parentPid } : {}),
      classification: pid <= 4 ? "system-protected" : "protected-prismux",
      ...(staticProtection.reason !== undefined
        ? { protectedReason: staticProtection.reason }
        : {}),
    };
  }

  // 2. 当前活跃进程树保护（含挂在当前主进程/当前守护进程下的子进程）
  if (
    activeTreePids !== undefined &&
    (activeTreePids.has(pid) ||
      (typeof meta?.parentPid === "number" &&
        meta.parentPid > 0 &&
        activeTreePids.has(meta.parentPid)))
  ) {
    return {
      pid,
      processName,
      ...(meta?.executablePath !== undefined ? { executablePath: meta.executablePath } : {}),
      ...(meta?.commandLine !== undefined ? { commandLine: meta.commandLine } : {}),
      ...(meta?.parentPid !== undefined ? { parentPid: meta.parentPid } : {}),
      classification: "protected-prismux",
      protectedReason: `进程 PID ${pid} 属于当前活跃 Prismux 进程树，禁止终止。`,
    };
  }

  // 3. 系统关键进程防线（结合 evaluateKillProtection 名称检查 + explorer 兜底）
  const stem = normalizeStem(processName);
  if (CRITICAL_OS_STEMS.has(stem)) {
    const osCheck = portScannerService.evaluateKillProtection(pid, {
      pid,
      processName,
      commandLine: null,
    });
    return {
      pid,
      processName,
      ...(meta?.executablePath !== undefined ? { executablePath: meta.executablePath } : {}),
      ...(meta?.commandLine !== undefined ? { commandLine: meta.commandLine } : {}),
      ...(meta?.parentPid !== undefined ? { parentPid: meta.parentPid } : {}),
      classification: "system-protected",
      protectedReason:
        osCheck.reason ?? `禁止终止系统关键进程「${processName}」（PID ${pid}）。`,
    };
  }

  if (!meta) {
    // 元数据不可用时按第三方保守处理：绝不误杀未知进程
    return {
      pid,
      processName,
      classification: "third-party",
    };
  }

  const matchesSameRole =
    role === "daemon"
      ? isPrismuxDaemonProcess(meta)
      : isPrismuxCoreServerProcess(meta);

  if (matchesSameRole) {
    return {
      pid,
      processName,
      ...(meta.executablePath !== undefined ? { executablePath: meta.executablePath } : {}),
      ...(meta.commandLine !== undefined ? { commandLine: meta.commandLine } : {}),
      ...(meta.parentPid !== undefined ? { parentPid: meta.parentPid } : {}),
      classification: "stale-same-role",
    };
  }

  if (isAnyPrismuxProcess(meta)) {
    return {
      pid,
      processName,
      ...(meta.executablePath !== undefined ? { executablePath: meta.executablePath } : {}),
      ...(meta.commandLine !== undefined ? { commandLine: meta.commandLine } : {}),
      ...(meta.parentPid !== undefined ? { parentPid: meta.parentPid } : {}),
      classification: "protected-prismux",
      protectedReason: `进程「${processName}」(PID ${pid}) 属于其他 Prismux 核心组件，跳过终止。`,
    };
  }

  return {
    pid,
    processName,
    ...(meta.executablePath !== undefined ? { executablePath: meta.executablePath } : {}),
    ...(meta.commandLine !== undefined ? { commandLine: meta.commandLine } : {}),
    ...(meta.parentPid !== undefined ? { parentPid: meta.parentPid } : {}),
    classification: "third-party",
  };
}

/**
 * Daemon / Core Server 启动阶段端口冲突治理器（M2）：
 * - 目标端口空闲时零开销直通；
 * - 若被失联残留的同类 `prismux-daemon` / `prismux-server` 占用，尝试优雅终止并等待端口释放；
 * - 若被第三方异类进程或受保护活跃进程占用，绝不终止对方，自动向上探测首个空闲端口并返回结构化规避结果。
 */
export class PortConflictResolver {
  private readonly portScannerService: PortScannerService;
  private readonly maxProbeAttempts: number;
  private readonly gracefulStopWaitMs: number;
  private readonly pollIntervalMs: number;
  private readonly inspectTimeoutMs: number;
  private readonly probePortBindableFn: (host: string, port: number) => Promise<boolean>;
  private readonly scanListeningSocketsFn: (() => Promise<RawListeningSocket[]>) | undefined;
  private readonly inspectProcessesFn: (
    pids: number[]
  ) => Promise<Map<number, ProcessMetadata>>;
  private readonly terminateProcessFn: (
    pid: number,
    signal?: NodeJS.Signals | number
  ) => Promise<void>;
  private readonly getActiveTreePidsFn: (() => readonly number[]) | undefined;

  constructor(options: PortConflictResolverOptions = {}) {
    this.portScannerService = options.portScannerService ?? new PortScannerService();
    this.maxProbeAttempts = Math.max(
      1,
      Math.floor(options.maxProbeAttempts ?? DEFAULT_MAX_PROBE_ATTEMPTS)
    );
    this.gracefulStopWaitMs = Math.max(
      50,
      Math.floor(options.gracefulStopWaitMs ?? DEFAULT_GRACEFUL_STOP_WAIT_MS)
    );
    this.pollIntervalMs = Math.max(
      10,
      Math.floor(options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS)
    );
    this.inspectTimeoutMs = Math.max(
      200,
      Math.floor(options.inspectTimeoutMs ?? DEFAULT_INSPECT_TIMEOUT_MS)
    );
    this.probePortBindableFn = options.probePortBindable ?? defaultProbePortBindable;
    this.scanListeningSocketsFn = options.scanListeningSockets;
    this.inspectProcessesFn =
      options.inspectProcesses ??
      ((pids) => defaultInspectSpecificProcesses(pids, this.inspectTimeoutMs));
    this.terminateProcessFn = options.terminateProcess ?? defaultGracefulTerminateProcess;
    this.getActiveTreePidsFn = options.getActiveTreePids;
  }

  private collectActiveTreePids(): Set<number> {
    const set = new Set<number>([process.pid]);
    if (process.ppid > 0) {
      set.add(process.ppid);
    }
    for (const envKey of ["PRISMUX_MAIN_PID", "PRISMUX_CORE_SERVER_PID"]) {
      const parsed = Number.parseInt(process.env[envKey] ?? "", 10);
      if (Number.isInteger(parsed) && parsed > 0) {
        set.add(parsed);
      }
    }
    if (this.getActiveTreePidsFn !== undefined) {
      for (const pid of this.getActiveTreePidsFn()) {
        if (Number.isInteger(pid) && pid > 0) {
          set.add(pid);
        }
      }
    }
    return set;
  }

  private async scanSocketsOnPort(
    host: string,
    port: number
  ): Promise<RawListeningSocket[]> {
    let rawSockets: RawListeningSocket[];
    if (this.scanListeningSocketsFn !== undefined) {
      rawSockets = await this.scanListeningSocketsFn();
    } else {
      const report = await this.portScannerService.scanPorts(undefined, {
        requireMetadata: true,
      });
      rawSockets = report.ports.map((entry) => ({
        pid: entry.pid,
        address: entry.bindHost || entry.address,
        port: entry.port,
        protocol: "tcp",
      }));
    }
    return rawSockets.filter(
      (sock) =>
        sock.port === port && doesListeningAddressConflictWithHost(sock.address, host)
    );
  }

  private async waitForPortFree(host: string, port: number): Promise<boolean> {
    const deadline = Date.now() + this.gracefulStopWaitMs;
    while (Date.now() <= deadline) {
      if (await this.probePortBindableFn(host, port)) {
        return true;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        break;
      }
      await sleep(Math.min(this.pollIntervalMs, remaining));
    }
    return this.probePortBindableFn(host, port);
  }

  private async findFirstAvailablePortUpward(
    host: string,
    startPort: number
  ): Promise<number> {
    const upperBound = Math.min(65535, startPort + this.maxProbeAttempts);
    for (let candidate = startPort + 1; candidate <= upperBound; candidate += 1) {
      if (await this.probePortBindableFn(host, candidate)) {
        return candidate;
      }
    }
    throw new Error(
      `无法为端口 ${startPort} 找到可用空闲端口（已向上探测 ${this.maxProbeAttempts} 个端口至 ${upperBound}）。`
    );
  }

  async resolvePort(
    request: ResolvePortConflictRequest
  ): Promise<PortConflictResolutionResult> {
    const host = request.host ?? "127.0.0.1";
    const requestedPort = request.requestedPort;

    if (!Number.isInteger(requestedPort) || requestedPort <= 0) {
      return {
        role: request.role,
        host,
        requestedPort,
        resolvedPort: requestedPort,
        reassigned: false,
        action: "bound-requested",
        occupant: null,
        message: null,
        resolvedAt: Date.now(),
      };
    }

    if (await this.probePortBindableFn(host, requestedPort)) {
      return {
        role: request.role,
        host,
        requestedPort,
        resolvedPort: requestedPort,
        reassigned: false,
        action: "bound-requested",
        occupant: null,
        message: null,
        resolvedAt: Date.now(),
      };
    }

    const activeTreePids = this.collectActiveTreePids();
    let occupants: PortOccupantInfo[] = [];
    try {
      const conflictingSockets = await this.scanSocketsOnPort(host, requestedPort);
      const uniquePids = [...new Set(conflictingSockets.map((s) => s.pid))];
      const metaMap =
        uniquePids.length > 0
          ? await this.inspectProcessesFn(uniquePids)
          : new Map<number, ProcessMetadata>();
      occupants = uniquePids.map((pid) =>
        classifyPortOccupant({
          role: request.role,
          pid,
          meta: metaMap.get(pid) ?? null,
          portScannerService: this.portScannerService,
          activeTreePids,
        })
      );
    } catch {
      occupants = [];
    }

    const primaryOccupant = occupants[0] ?? null;
    const allStaleSameRole =
      occupants.length > 0 &&
      occupants.every((occ) => occ.classification === "stale-same-role");

    if (allStaleSameRole) {
      for (const stale of occupants) {
        try {
          await this.terminateProcessFn(stale.pid, "SIGTERM");
        } catch {
          // 优雅终止失败时继续等待检测或回退到向上探测端口
        }
      }
      const released = await this.waitForPortFree(host, requestedPort);
      if (released) {
        const serviceLabel =
          request.role === "daemon" ? "Prismux Daemon" : "Prismux Core Server";
        return {
          role: request.role,
          host,
          requestedPort,
          resolvedPort: requestedPort,
          reassigned: false,
          action: "reclaimed-stale",
          occupant: primaryOccupant,
          message: `检测到端口 ${requestedPort} 被失联残留的同类 ${serviceLabel} 进程（${primaryOccupant!.processName}, PID ${primaryOccupant!.pid}）占用，已优雅终止并回收端口。`,
          resolvedAt: Date.now(),
        };
      }
    }

    // 第三方异类进程、受保护系统/活跃进程或残留进程未能在限时内释放：绝不误杀，向上探测首个空闲端口
    const resolvedPort = await this.findFirstAvailablePortUpward(host, requestedPort);
    const roleLabel =
      request.role === "daemon" ? "Daemon 监听端口" : "Core Server 监听端口";
    let message: string;
    if (primaryOccupant === null) {
      message = `${roleLabel} ${requestedPort} 已被其他进程占用，已自动规避并切换至空闲端口 ${resolvedPort}。`;
    } else if (primaryOccupant.classification === "third-party") {
      message = `${roleLabel} ${requestedPort} 已被第三方进程「${primaryOccupant.processName}」(PID ${primaryOccupant.pid}) 占用，未终止该进程，已自动切换至空闲端口 ${resolvedPort}。`;
    } else if (primaryOccupant.classification === "stale-same-role") {
      message = `${roleLabel} ${requestedPort} 的残留进程「${primaryOccupant.processName}」(PID ${primaryOccupant.pid}) 未及时释放端口，已自动切换至空闲端口 ${resolvedPort}。`;
    } else {
      message = `${roleLabel} ${requestedPort} 已被受保护进程「${primaryOccupant.processName}」(PID ${primaryOccupant.pid}) 占用，已自动切换至空闲端口 ${resolvedPort}。`;
    }

    return {
      role: request.role,
      host,
      requestedPort,
      resolvedPort,
      reassigned: true,
      action: "reassigned-fallback",
      occupant: primaryOccupant,
      message,
      resolvedAt: Date.now(),
    };
  }
}
