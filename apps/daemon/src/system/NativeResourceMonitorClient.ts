import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeStringDecoder from "node:string_decoder";
import * as NodeURL from "node:url";
import { sanitizeChildEnv } from "../core/CoreServerSupervisor.js";

export const NATIVE_MONITOR_PROTOCOL_VERSION = 3;

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 3_000;
const DEFAULT_SAMPLE_TIMEOUT_MS = 5_000;
const DEFAULT_MISSING_BINARY_COOLDOWN_MS = 60_000;
const DEFAULT_INITIAL_FAILURE_BACKOFF_MS = 5_000;
const DEFAULT_MAX_FAILURE_BACKOFF_MS = 60_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 500;
const TASKKILL_TIMEOUT_MS = 5_000;
const MAX_NDJSON_LINE_BYTES = 8 * 1024 * 1024;

export interface OsProcessSnapshotEntry {
  pid: number;
  parentPid: number | null;
  processName: string;
  commandLine: string | null;
  memoryBytes: number | null;
  privateMemoryBytes: number | null;
  /** Windows Task Manager "Memory (Private Working Set)" in bytes when queried from PerfProc or native sidecar. */
  privateWorkingSetBytes?: number | null;
  cpuSeconds: number | null;
  cpuPercent: number | null;
  /** Exact wall-clock epoch ms when OS process CPU counters were captured (immune to post-query overhead). */
  sampledAtMs?: number;
}

export interface NativeResourceMonitorClientLike {
  sampleProcessTree(
    rootPids: readonly number[],
    timeoutMs: number,
  ): Promise<Map<number, OsProcessSnapshotEntry> | null>;
  getSidecarPid(): number | null;
  isAvailable(): boolean;
  dispose(): void;
}

export interface ResolveNativeMonitorBinaryOptions {
  platform?: NodeJS.Platform;
  arch?: NodeJS.Architecture;
  env?: Record<string, string | undefined>;
  resourcesPath?: string | null;
  execPath?: string;
  moduleDir?: string;
}

export interface NativeResourceMonitorClientOptions {
  binaryPath?: string;
  commandArgs?: readonly string[];
  resolveBinary?: () => Promise<string | null>;
  handshakeTimeoutMs?: number;
  missingBinaryCooldownMs?: number;
  initialFailureBackoffMs?: number;
  maxFailureBackoffMs?: number;
  platform?: NodeJS.Platform;
  now?: () => number;
}

interface HelloWaiter {
  readonly resolve: (sidecarPid: number | null) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

interface PendingSampleRequest {
  readonly resolve: (entries: Map<number, OsProcessSnapshotEntry>) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePositiveInt(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) {
    return raw;
  }
  return null;
}

function parseNonNegativeNumber(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return raw;
  }
  return null;
}

function clampPercentTwoDecimals(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  if (value > 100) return 100;
  return Math.round(value * 100) / 100;
}

function nativeMonitorBinaryName(platform: NodeJS.Platform): string {
  return platform === "win32" ? "prismux-resource-monitor.exe" : "prismux-resource-monitor";
}

function resolvePlatformKey(platform: NodeJS.Platform, arch: NodeJS.Architecture): string | null {
  if (
    (platform !== "win32" && platform !== "darwin" && platform !== "linux") ||
    (arch !== "x64" && arch !== "arm64")
  ) {
    return null;
  }
  return `${platform}-${arch}`;
}

function resolveRustTarget(platform: NodeJS.Platform, arch: NodeJS.Architecture): string | null {
  if (platform === "win32") {
    return arch === "arm64"
      ? "aarch64-pc-windows-msvc"
      : arch === "x64"
        ? "x86_64-pc-windows-msvc"
        : null;
  }
  if (platform === "darwin") {
    return arch === "arm64"
      ? "aarch64-apple-darwin"
      : arch === "x64"
        ? "x86_64-apple-darwin"
        : null;
  }
  if (platform === "linux") {
    return arch === "arm64"
      ? "aarch64-unknown-linux-gnu"
      : arch === "x64"
        ? "x86_64-unknown-linux-gnu"
        : null;
  }
  return null;
}

function readProcessResourcesPath(): string | null {
  const raw: unknown = Reflect.get(NodeProcess, "resourcesPath");
  if (typeof raw === "string" && raw.trim().length > 0) {
    return raw.trim();
  }
  return null;
}

async function isExecutableRegularFile(
  candidatePath: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  try {
    const info = await NodeFSP.stat(candidatePath);
    if (!info.isFile()) {
      return false;
    }
    if (platform !== "win32" && (info.mode & 0o111) === 0) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Locates the native `prismux-resource-monitor` Rust binary asynchronously using
 * `node:fs/promises.stat` with zero synchronous filesystem calls.
 */
export async function resolveNativeResourceMonitorBinaryAsync(
  explicitPath?: string,
  options: ResolveNativeMonitorBinaryOptions = {},
): Promise<string | null> {
  const platform = options.platform ?? NodeProcess.platform;
  const arch = options.arch ?? NodeProcess.arch;
  const env = options.env ?? NodeProcess.env;
  const resourcesPath =
    options.resourcesPath !== undefined ? options.resourcesPath : readProcessResourcesPath();
  const execPath = options.execPath ?? NodeProcess.execPath;
  const moduleDir = options.moduleDir ?? NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
  const bin = nativeMonitorBinaryName(platform);
  const platformKey = resolvePlatformKey(platform, arch);
  const rustTarget = resolveRustTarget(platform, arch);

  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (candidatePath: string | null | undefined): void => {
    if (!candidatePath) return;
    const trimmed = candidatePath.trim();
    if (trimmed.length === 0) return;
    const normalized = NodePath.resolve(trimmed);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      candidates.push(normalized);
    }
  };

  // 1. Explicit path or PRISMUX_RESOURCE_MONITOR_PATH override
  addCandidate(explicitPath);
  addCandidate(env["PRISMUX_RESOURCE_MONITOR_PATH"]);

  // 2. Packaged Electron resource paths
  const execDir = execPath ? NodePath.dirname(execPath) : null;
  const baseDirs = [resourcesPath, execDir, moduleDir].filter(
    (dir): dir is string => typeof dir === "string" && dir.trim().length > 0,
  );
  for (const baseDir of baseDirs) {
    if (platformKey !== null) {
      addCandidate(NodePath.resolve(baseDir, "resource-monitor", platformKey, bin));
    }
    addCandidate(NodePath.resolve(baseDir, "resource-monitor", bin));
    addCandidate(NodePath.resolve(baseDir, "..", "resource-monitor", bin));
    addCandidate(NodePath.resolve(baseDir, "..", "..", "resource-monitor", bin));
  }
  if (execDir) {
    if (platformKey !== null) {
      addCandidate(NodePath.resolve(execDir, "resources", "resource-monitor", platformKey, bin));
    }
    addCandidate(NodePath.resolve(execDir, "resources", "resource-monitor", bin));
  }
  // Packaged daemon path: <resources>/prismux-daemon/dist/system -> <resources>/resource-monitor/<bin>
  if (platformKey !== null) {
    addCandidate(
      NodePath.resolve(moduleDir, "..", "..", "..", "resource-monitor", platformKey, bin),
    );
  }
  addCandidate(NodePath.resolve(moduleDir, "..", "..", "..", "resource-monitor", bin));

  // 3. Monorepo dev build paths relative to moduleDir (apps/daemon/{src,dist}/system -> repo root)
  const repoRoot = NodePath.resolve(moduleDir, "..", "..", "..", "..");
  addCandidate(
    NodePath.join(repoRoot, "apps", "desktop", "prod-resources", "resource-monitor", bin),
  );
  if (rustTarget !== null) {
    addCandidate(
      NodePath.join(repoRoot, "native", "resource-monitor", "target", rustTarget, "release", bin),
    );
  }
  addCandidate(NodePath.join(repoRoot, "native", "resource-monitor", "target", "release", bin));
  addCandidate(NodePath.join(repoRoot, "native", "resource-monitor", "target", "debug", bin));

  for (const candidate of candidates) {
    if (await isExecutableRegularFile(candidate, platform)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Maps a protocol v3 `snapshot` event emitted by `prismux-resource-monitor`
 * into the Daemon's `OsProcessSnapshotEntry` table.
 */
export function parseNativeSnapshotToProcessTree(
  snapshot: unknown,
  platform: NodeJS.Platform = NodeProcess.platform,
): Map<number, OsProcessSnapshotEntry> {
  const result = new Map<number, OsProcessSnapshotEntry>();
  if (!isRecord(snapshot)) {
    return result;
  }
  const rawProcesses = snapshot["processes"];
  if (!Array.isArray(rawProcesses)) {
    return result;
  }

  const sampledAtRaw = parseNonNegativeNumber(snapshot["sampledAtUnixMs"]);
  const sampledAtMs = sampledAtRaw !== null && sampledAtRaw > 0 ? sampledAtRaw : undefined;

  for (const item of rawProcesses) {
    if (!isRecord(item)) continue;
    const pid = parsePositiveInt(item["pid"]);
    if (pid === null) continue;

    const parentPid = parsePositiveInt(item["ppid"]);
    const rawName = typeof item["name"] === "string" ? item["name"].trim() : "";
    const processName = rawName.length > 0 ? rawName : `pid-${pid}`;
    const rawCommand = typeof item["command"] === "string" ? item["command"].trim() : "";
    const commandLine = rawCommand.length > 0 ? rawCommand : null;

    const residentBytes = parseNonNegativeNumber(item["residentBytes"]);
    // On Windows fast-path, `native/resource-monitor` populates `virtualBytes` with
    // `pagefile_usage` (Windows Private Commit Charge / Private Bytes). On POSIX `virtualBytes` is VSZ.
    const privateCommitBytes =
      platform === "win32" ? parseNonNegativeNumber(item["virtualBytes"]) : null;
    const cpuTimeMs = parseNonNegativeNumber(item["cpuTimeMs"]);
    const cpuSeconds = cpuTimeMs !== null ? cpuTimeMs / 1000 : null;
    const rawCpuPercent = parseNonNegativeNumber(item["cpuPercent"]);
    const cpuPercent = rawCpuPercent !== null ? clampPercentTwoDecimals(rawCpuPercent) : null;

    result.set(pid, {
      pid,
      parentPid,
      processName,
      commandLine,
      memoryBytes: residentBytes,
      privateWorkingSetBytes: platform === "win32" ? residentBytes : null,
      privateMemoryBytes: privateCommitBytes,
      cpuSeconds,
      cpuPercent,
      ...(sampledAtMs !== undefined ? { sampledAtMs } : {}),
    });
  }

  return result;
}

function forceKillChildProcess(child: NodeChildProcess.ChildProcess): void {
  const pid = child.pid;
  if (NodeProcess.platform === "win32" && typeof pid === "number" && pid > 0) {
    try {
      const killer = NodeChildProcess.execFile(
        "taskkill",
        ["/PID", String(pid), "/T", "/F"],
        { timeout: TASKKILL_TIMEOUT_MS, windowsHide: true },
        () => {
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill("SIGKILL");
            } catch {
              // Ignore exit race
            }
          }
        },
      );
      killer.unref();
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore exit race
      }
    }
    return;
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Ignore exit race
  }
}

/**
 * Persistent NDJSON protocol v3 client for the native Rust `prismux-resource-monitor`
 * sidecar (`sampleIntervalMs: 0` on-demand sampling, zero idle CPU).
 */
export class NativeResourceMonitorClient implements NativeResourceMonitorClientLike {
  private readonly explicitBinaryPath: string | undefined;
  private readonly commandArgs: readonly string[];
  private readonly resolveBinaryFn: (() => Promise<string | null>) | undefined;
  private readonly handshakeTimeoutMs: number;
  private readonly missingBinaryCooldownMs: number;
  private readonly initialFailureBackoffMs: number;
  private readonly maxFailureBackoffMs: number;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => number;

  private child: NodeChildProcess.ChildProcess | null = null;
  private sidecarPid: number | null = null;
  private ready = false;
  private disposed = false;

  private resolvedBinaryPath: string | null | undefined = undefined;
  private configuredRootPid: number | null = null;
  private configuredExternalPidsKey: string | null = null;

  private stdoutDecoder = new NodeStringDecoder.StringDecoder("utf8");
  private stdoutBuffer = "";
  private requestSeq = 0;

  private nextRetryAtMs = 0;
  private consecutiveFailures = 0;

  private helloWaiter: HelloWaiter | null = null;
  private readonly pendingRequests = new Map<string, PendingSampleRequest>();
  private sampleQueue: Promise<void> = Promise.resolve();

  constructor(options: NativeResourceMonitorClientOptions = {}) {
    this.explicitBinaryPath = options.binaryPath;
    this.commandArgs = options.commandArgs ?? [];
    this.resolveBinaryFn = options.resolveBinary;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.missingBinaryCooldownMs =
      options.missingBinaryCooldownMs ?? DEFAULT_MISSING_BINARY_COOLDOWN_MS;
    this.initialFailureBackoffMs =
      options.initialFailureBackoffMs ?? DEFAULT_INITIAL_FAILURE_BACKOFF_MS;
    this.maxFailureBackoffMs = options.maxFailureBackoffMs ?? DEFAULT_MAX_FAILURE_BACKOFF_MS;
    this.platform = options.platform ?? NodeProcess.platform;
    this.now = options.now ?? (() => Date.now());
  }

  getSidecarPid(): number | null {
    return this.isChildAlive() && this.ready ? this.sidecarPid : null;
  }

  isAvailable(): boolean {
    if (this.disposed) {
      return false;
    }
    if (this.isChildAlive() && this.ready) {
      return true;
    }
    return this.now() >= this.nextRetryAtMs;
  }

  async sampleProcessTree(
    rootPids: readonly number[],
    timeoutMs: number = DEFAULT_SAMPLE_TIMEOUT_MS,
  ): Promise<Map<number, OsProcessSnapshotEntry> | null> {
    if (this.disposed) {
      return null;
    }
    const previous = this.sampleQueue;
    let releaseQueue!: () => void;
    this.sampleQueue = new Promise<void>((resolveQueue) => {
      releaseQueue = resolveQueue;
    });

    await previous;
    try {
      return await this.executeSample(rootPids, timeoutMs);
    } finally {
      releaseQueue();
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.failAllPending(new Error("NativeResourceMonitorClient disposed"));

    const activeChild = this.child;
    this.resetProcessState();
    if (!activeChild) {
      return;
    }

    try {
      if (activeChild.stdin && !activeChild.stdin.destroyed && activeChild.stdin.writable) {
        activeChild.stdin.write(
          `${JSON.stringify({ version: NATIVE_MONITOR_PROTOCOL_VERSION, type: "shutdown" })}\n`,
        );
        activeChild.stdin.end();
      }
    } catch {
      // Ignore write/pipe error during shutdown
    }

    const graceTimer = setTimeout(() => {
      if (activeChild.exitCode === null && activeChild.signalCode === null) {
        forceKillChildProcess(activeChild);
      }
    }, DEFAULT_SHUTDOWN_GRACE_MS);
    graceTimer.unref();

    activeChild.once("exit", () => {
      clearTimeout(graceTimer);
    });
    activeChild.unref();
  }

  private isChildAlive(): boolean {
    return (
      this.child !== null &&
      this.child.exitCode === null &&
      this.child.signalCode === null &&
      !this.child.killed
    );
  }

  private resetProcessState(): void {
    this.child = null;
    this.sidecarPid = null;
    this.ready = false;
    this.configuredRootPid = null;
    this.configuredExternalPidsKey = null;
    this.stdoutDecoder = new NodeStringDecoder.StringDecoder("utf8");
    this.stdoutBuffer = "";
  }

  private failAllPending(error: Error): void {
    if (this.helloWaiter !== null) {
      const waiter = this.helloWaiter;
      this.helloWaiter = null;
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    for (const [reqId, pending] of this.pendingRequests.entries()) {
      this.pendingRequests.delete(reqId);
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }

  private applyRuntimeFailureBackoff(): void {
    this.consecutiveFailures += 1;
    const delayMs = Math.min(
      this.maxFailureBackoffMs,
      this.initialFailureBackoffMs * 2 ** Math.max(0, this.consecutiveFailures - 1),
    );
    this.nextRetryAtMs = this.now() + delayMs;
  }

  private teardownChildAndBackoff(error: Error, invalidateBinaryCache: boolean = false): void {
    const activeChild = this.child;
    this.resetProcessState();
    if (invalidateBinaryCache) {
      this.resolvedBinaryPath = undefined;
    }
    this.failAllPending(error);
    if (!this.disposed) {
      this.applyRuntimeFailureBackoff();
    }
    if (activeChild && activeChild.exitCode === null && activeChild.signalCode === null) {
      forceKillChildProcess(activeChild);
    }
  }

  private async resolveBinary(): Promise<string | null> {
    if (typeof this.resolvedBinaryPath === "string") {
      return this.resolvedBinaryPath;
    }
    const found = this.resolveBinaryFn
      ? await this.resolveBinaryFn()
      : await resolveNativeResourceMonitorBinaryAsync(this.explicitBinaryPath, {
          platform: this.platform,
        });
    this.resolvedBinaryPath = found;
    return found;
  }

  private async ensureReady(deadlineMs: number): Promise<boolean> {
    if (this.disposed) {
      return false;
    }
    if (this.isChildAlive() && this.ready) {
      return true;
    }
    if (this.now() < this.nextRetryAtMs) {
      return false;
    }

    const binaryPath = await this.resolveBinary();
    if (this.disposed) {
      return false;
    }
    if (!binaryPath) {
      this.nextRetryAtMs = this.now() + this.missingBinaryCooldownMs;
      return false;
    }

    const remainingMs = deadlineMs - this.now();
    if (remainingMs <= 0) {
      this.applyRuntimeFailureBackoff();
      return false;
    }
    const handshakeBudgetMs = Math.max(50, Math.min(this.handshakeTimeoutMs, remainingMs));

    let spawned: NodeChildProcess.ChildProcess;
    try {
      spawned = NodeChildProcess.spawn(binaryPath, [...this.commandArgs], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: sanitizeChildEnv(NodeProcess.env),
      });
    } catch {
      this.resolvedBinaryPath = undefined;
      this.applyRuntimeFailureBackoff();
      return false;
    }

    this.resetProcessState();
    this.child = spawned;

    spawned.stdin?.on("error", () => {
      // Ignore EPIPE during abrupt sidecar exit or disposal
    });
    spawned.stderr?.on("data", () => {
      // Drain stderr to prevent pipe backpressure stalls
    });
    spawned.stdout?.on("data", (chunk: Buffer) => {
      if (this.child !== spawned) return;
      this.handleStdoutChunk(chunk);
    });
    spawned.on("error", (err: Error) => {
      if (this.child !== spawned) return;
      this.teardownChildAndBackoff(err, true);
    });
    spawned.on("exit", (code, signal) => {
      if (this.child !== spawned) return;
      const reason = new Error(
        `Native resource monitor exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
      );
      this.resetProcessState();
      this.failAllPending(reason);
      if (!this.disposed) {
        this.applyRuntimeFailureBackoff();
      }
    });

    try {
      const sidecarPid = await new Promise<number | null>((resolveHello, rejectHello) => {
        const timer = setTimeout(() => {
          if (this.helloWaiter?.timer === timer) {
            this.helloWaiter = null;
          }
          rejectHello(
            new Error(
              `Native resource monitor hello handshake timed out after ${handshakeBudgetMs}ms`,
            ),
          );
        }, handshakeBudgetMs);
        timer.unref();
        this.helloWaiter = { resolve: resolveHello, reject: rejectHello, timer };
      });
      if (this.disposed || this.child !== spawned) {
        return false;
      }
      this.sidecarPid = sidecarPid ?? parsePositiveInt(spawned.pid);
      this.ready = true;
      return true;
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      if (this.child === spawned) {
        this.teardownChildAndBackoff(error, false);
      }
      return false;
    }
  }

  private handleStdoutChunk(chunk: Buffer): void {
    const decoded = this.stdoutDecoder.write(chunk);
    if (decoded.length === 0) return;

    this.stdoutBuffer += decoded;
    if (this.stdoutBuffer.length > MAX_NDJSON_LINE_BYTES && !this.stdoutBuffer.includes("\n")) {
      this.teardownChildAndBackoff(
        new Error("Native resource monitor emitted an oversized NDJSON line"),
      );
      return;
    }

    let newlineIndex = this.stdoutBuffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const rawLine = this.stdoutBuffer.slice(0, newlineIndex).replace(/\r$/, "").trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      if (rawLine.length > 0) {
        this.handleProtocolLine(rawLine);
      }
      if (this.child === null) {
        return;
      }
      newlineIndex = this.stdoutBuffer.indexOf("\n");
    }
  }

  private handleProtocolLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      return;
    }
    if (!isRecord(parsed)) {
      return;
    }

    const eventType = parsed["type"];
    const version = parsed["version"];

    if (eventType === "hello") {
      const waiter = this.helloWaiter;
      if (waiter !== null) {
        this.helloWaiter = null;
        clearTimeout(waiter.timer);
        if (version !== NATIVE_MONITOR_PROTOCOL_VERSION) {
          waiter.reject(
            new Error(
              `Native resource monitor protocol mismatch: expected ${NATIVE_MONITOR_PROTOCOL_VERSION}, received ${String(version)}`,
            ),
          );
          return;
        }
        const pid = parsePositiveInt(parsed["sidecarPid"]);
        waiter.resolve(pid);
      }
      return;
    }

    if (eventType === "snapshot") {
      if (version !== NATIVE_MONITOR_PROTOCOL_VERSION) {
        return;
      }
      const requestId = typeof parsed["requestId"] === "string" ? parsed["requestId"] : null;
      if (requestId === null) {
        return;
      }
      const pending = this.pendingRequests.get(requestId);
      if (!pending) {
        return;
      }
      this.pendingRequests.delete(requestId);
      clearTimeout(pending.timer);
      pending.resolve(parseNativeSnapshotToProcessTree(parsed, this.platform));
      return;
    }

    if (eventType === "error") {
      const recoverable = parsed["recoverable"];
      const message =
        typeof parsed["message"] === "string" ? parsed["message"] : "Native monitor protocol error";
      if (recoverable === false) {
        this.teardownChildAndBackoff(new Error(message));
      } else {
        if (parsed["code"] === "not-configured") {
          this.configuredRootPid = null;
          this.configuredExternalPidsKey = null;
        }
        if (this.pendingRequests.size > 0) {
          this.failAllPending(new Error(message));
        }
      }
    }
  }

  private writeCommand(payload: Record<string, unknown>): void {
    const activeChild = this.child;
    if (
      !activeChild ||
      !activeChild.stdin ||
      activeChild.stdin.destroyed ||
      !activeChild.stdin.writable
    ) {
      throw new Error("Native resource monitor stdin is not writable");
    }
    activeChild.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private async executeSample(
    rootPids: readonly number[],
    timeoutMs: number,
  ): Promise<Map<number, OsProcessSnapshotEntry> | null> {
    const safeBudgetMs =
      Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_SAMPLE_TIMEOUT_MS;
    const deadlineMs = this.now() + safeBudgetMs;

    const ready = await this.ensureReady(deadlineMs);
    if (!ready || this.disposed || !this.isChildAlive()) {
      return null;
    }

    const sanitizedRoots: number[] = [];
    const seenRoots = new Set<number>();
    for (const candidate of rootPids) {
      if (Number.isInteger(candidate) && candidate > 0 && !seenRoots.has(candidate)) {
        seenRoots.add(candidate);
        sanitizedRoots.push(candidate);
      }
    }
    if (sanitizedRoots.length === 0) {
      sanitizedRoots.push(NodeProcess.pid);
    }

    const primaryRootPid = sanitizedRoots[0]!;
    const externalPids = sanitizedRoots.slice(1).sort((a, b) => a - b);
    const externalKey = externalPids.join(",");
    const externalProcesses = externalPids.map((pid) => ({ pid }));

    try {
      if (this.configuredRootPid !== primaryRootPid) {
        this.writeCommand({
          version: NATIVE_MONITOR_PROTOCOL_VERSION,
          type: "configure",
          rootPid: primaryRootPid,
          sampleIntervalMs: 0,
          externalProcesses,
        });
        this.configuredRootPid = primaryRootPid;
        this.configuredExternalPidsKey = externalKey;
      } else if (this.configuredExternalPidsKey !== externalKey) {
        this.writeCommand({
          version: NATIVE_MONITOR_PROTOCOL_VERSION,
          type: "setExternalProcesses",
          processes: externalProcesses,
        });
        this.configuredExternalPidsKey = externalKey;
      }

      const remainingMs = deadlineMs - this.now();
      if (remainingMs <= 0) {
        throw new Error(`Native resource monitor sample timed out after ${safeBudgetMs}ms`);
      }

      const requestId = `req-${++this.requestSeq}`;
      const entries = await new Promise<Map<number, OsProcessSnapshotEntry>>(
        (resolveSample, rejectSample) => {
          const timer = setTimeout(() => {
            this.pendingRequests.delete(requestId);
            rejectSample(
              new Error(`Native resource monitor sampleNow timed out after ${remainingMs}ms`),
            );
          }, remainingMs);
          timer.unref();
          this.pendingRequests.set(requestId, {
            resolve: resolveSample,
            reject: rejectSample,
            timer,
          });

          try {
            this.writeCommand({
              version: NATIVE_MONITOR_PROTOCOL_VERSION,
              type: "sampleNow",
              requestId,
            });
          } catch (writeErr) {
            this.pendingRequests.delete(requestId);
            clearTimeout(timer);
            rejectSample(writeErr instanceof Error ? writeErr : new Error(String(writeErr)));
          }
        },
      );

      this.consecutiveFailures = 0;
      this.nextRetryAtMs = 0;
      return entries;
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.teardownChildAndBackoff(error, false);
      return null;
    }
  }
}
