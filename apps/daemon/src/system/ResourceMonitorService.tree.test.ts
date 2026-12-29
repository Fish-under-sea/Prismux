import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeTest from "node:test";
import { PersistentPtyPool } from "../pty/PersistentPtyPool.js";
import {
  NATIVE_MONITOR_PROTOCOL_VERSION,
  NativeResourceMonitorClient,
  parseNativeSnapshotToProcessTree,
  resolveNativeResourceMonitorBinaryAsync,
} from "./NativeResourceMonitorClient.js";
import {
  ResourceMonitorService,
  classifyOsProcessEntry,
  type HostMetricsReport,
  type OsProcessSnapshotEntry,
} from "./ResourceMonitorService.js";

const BASE_EPOCH_MS = 1_760_000_000_000;

function isProcessAlive(pid: number): boolean {
  try {
    NodeProcess.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function makeHostReport(
  collectedAt: number,
  overrides: Partial<HostMetricsReport> = {},
): HostMetricsReport {
  return {
    collectedAt,
    mainPid: 4000,
    cpuCores: 16,
    cpuScale: "system-total",
    coreServer: {
      pid: 4001,
      ready: true,
      desiredRunning: true,
      state: "running",
      hostedBy: "electron",
      httpUrl: "http://127.0.0.1:3773",
    },
    electronProcesses: [
      {
        pid: 4000,
        type: "Browser",
        cpuPercent: 1.2,
        workingSetBytes: 300_000_000,
        privateMemoryBytes: 110_000_000,
      },
      {
        pid: 4002,
        type: "Tab",
        name: "Workbench",
        cpuPercent: 2.5,
        workingSetBytes: 600_000_000,
        privateMemoryBytes: 240_000_000,
      },
    ],
    ...overrides,
  };
}

NodeTest.test(
  "parseNativeSnapshotToProcessTree maps protocol v3 ProcessSample accurately on Windows and POSIX",
  () => {
    const snapshot = {
      version: NATIVE_MONITOR_PROTOCOL_VERSION,
      type: "snapshot",
      sequence: 1,
      sampledAtUnixMs: BASE_EPOCH_MS + 123,
      requestId: "req-1",
      processes: [
        {
          pid: 4001,
          ppid: 4000,
          startTimeMs: BASE_EPOCH_MS,
          runTimeMs: 5_000,
          name: "node.exe",
          command: "node apps/server/dist/index.mjs",
          status: "Run",
          cpuPercent: 6.256,
          cpuTimeMs: 12_500,
          residentBytes: 185_000_000,
          virtualBytes: 250_000_000,
          ioReadBytes: 0,
          ioWriteBytes: 0,
        },
        {
          pid: 4010,
          ppid: 0,
          name: "",
          command: "",
          cpuPercent: 145,
          cpuTimeMs: 400,
          residentBytes: 50_000_000,
        },
        { pid: 0, ppid: 0, name: "System Idle Process", cpuPercent: 50, residentBytes: 8192 },
      ],
    };

    const winTree = parseNativeSnapshotToProcessTree(snapshot, "win32");
    NodeAssert.equal(winTree.size, 2);
    const serverWin = winTree.get(4001);
    NodeAssert.ok(serverWin !== undefined);
    NodeAssert.equal(serverWin.parentPid, 4000);
    NodeAssert.equal(serverWin.processName, "node.exe");
    NodeAssert.equal(serverWin.commandLine, "node apps/server/dist/index.mjs");
    NodeAssert.equal(serverWin.memoryBytes, 185_000_000);
    NodeAssert.equal(serverWin.privateWorkingSetBytes, 185_000_000);
    NodeAssert.equal(serverWin.privateMemoryBytes, 250_000_000);
    NodeAssert.equal(serverWin.cpuSeconds, 12.5);
    NodeAssert.equal(serverWin.cpuPercent, 6.26);
    NodeAssert.equal(serverWin.sampledAtMs, BASE_EPOCH_MS + 123);

    const orphanWin = winTree.get(4010);
    NodeAssert.ok(orphanWin !== undefined);
    NodeAssert.equal(orphanWin.parentPid, null);
    NodeAssert.equal(orphanWin.processName, "pid-4010");
    NodeAssert.equal(orphanWin.commandLine, null);
    NodeAssert.equal(orphanWin.cpuPercent, 100);

    const linuxTree = parseNativeSnapshotToProcessTree(snapshot, "linux");
    NodeAssert.equal(linuxTree.get(4001)?.privateWorkingSetBytes, null);
    NodeAssert.equal(linuxTree.get(4001)?.privateMemoryBytes, null);
    NodeAssert.equal(linuxTree.get(4001)?.memoryBytes, 185_000_000);
  },
);

NodeTest.test(
  "resolveNativeResourceMonitorBinaryAsync locates explicit files asynchronously and ignores directories",
  async () => {
    const tempDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "prismux-resmon-bin-"));
    try {
      const fakeBin = NodePath.join(
        tempDir,
        NodeProcess.platform === "win32"
          ? "prismux-resource-monitor.exe"
          : "prismux-resource-monitor",
      );
      await NodeFSP.writeFile(fakeBin, "stub", { mode: 0o755 });

      const resolved = await resolveNativeResourceMonitorBinaryAsync(fakeBin, {
        env: {},
        resourcesPath: null,
        execPath: NodePath.join(tempDir, "missing-node"),
        moduleDir: tempDir,
      });
      NodeAssert.equal(resolved, fakeBin);

      const directoryIgnored = await resolveNativeResourceMonitorBinaryAsync(tempDir, {
        env: {},
        resourcesPath: null,
        execPath: NodePath.join(tempDir, "missing-node"),
        moduleDir: tempDir,
      });
      NodeAssert.equal(directoryIgnored, null);
    } finally {
      await NodeFSP.rm(tempDir, { recursive: true, force: true });
    }
  },
);

NodeTest.test(
  "forceRefresh: false with fresh hostReport and cold cache captures corePid and depth-3 Agent/PTY descendants without double counting",
  async () => {
    let clockMs = BASE_EPOCH_MS;
    const pool = new PersistentPtyPool();
    const baseTree = new Map<number, OsProcessSnapshotEntry>([
      [
        4000,
        {
          pid: 4000,
          parentPid: 1,
          processName: "Prismux.exe",
          commandLine: "Prismux.exe",
          memoryBytes: 85_000_000,
          privateWorkingSetBytes: 85_000_000,
          privateMemoryBytes: 110_000_000,
          cpuSeconds: 5.0,
          cpuPercent: 1.2,
        },
      ],
      [
        4002,
        {
          pid: 4002,
          parentPid: 4000,
          processName: "Prismux.exe",
          commandLine: "Prismux.exe --type=renderer",
          memoryBytes: 165_000_000,
          privateWorkingSetBytes: 165_000_000,
          privateMemoryBytes: 240_000_000,
          cpuSeconds: 8.0,
          cpuPercent: 2.5,
        },
      ],
      [
        NodeProcess.pid,
        {
          pid: NodeProcess.pid,
          parentPid: 4000,
          processName: "node.exe",
          commandLine: "node apps/daemon/dist/cli.js",
          memoryBytes: 60_000_000,
          privateWorkingSetBytes: 60_000_000,
          privateMemoryBytes: 75_000_000,
          cpuSeconds: 1.5,
          cpuPercent: 0.3,
        },
      ],
      [
        4001,
        {
          pid: 4001,
          parentPid: 4000,
          processName: "node.exe",
          commandLine: "node apps/server/dist/index.mjs",
          memoryBytes: 210_000_000,
          privateWorkingSetBytes: 210_000_000,
          privateMemoryBytes: 260_000_000,
          cpuSeconds: 12.0,
          cpuPercent: 4.5,
        },
      ],
      // Depth 1 child of corePid: Claude Code agent
      [
        4010,
        {
          pid: 4010,
          parentPid: 4001,
          processName: "node.exe",
          commandLine: "node @anthropic-ai/claude-code/cli.js",
          memoryBytes: 320_000_000,
          privateWorkingSetBytes: 320_000_000,
          privateMemoryBytes: 390_000_000,
          cpuSeconds: 20.0,
          cpuPercent: 6.8,
        },
      ],
      // Depth 2 grandchild: node helper spawned by claude
      [
        4020,
        {
          pid: 4020,
          parentPid: 4010,
          processName: "node.exe",
          commandLine: "node vitest run",
          memoryBytes: 140_000_000,
          privateWorkingSetBytes: 140_000_000,
          privateMemoryBytes: 170_000_000,
          cpuSeconds: 9.0,
          cpuPercent: 3.4,
        },
      ],
      // Depth 3 great-grandchild: git spawned by node helper
      [
        4030,
        {
          pid: 4030,
          parentPid: 4020,
          processName: "git.exe",
          commandLine: "git status --porcelain",
          memoryBytes: 25_000_000,
          privateWorkingSetBytes: 25_000_000,
          privateMemoryBytes: 35_000_000,
          cpuSeconds: 1.0,
          cpuPercent: 1.1,
        },
      ],
    ]);

    let sampleCalls = 0;
    const monitor = new ResourceMonitorService({
      ptyPool: pool,
      mainPid: 4000,
      treeCacheTtlMs: 5_000,
      now: () => clockMs,
      sampleProcessTree: async () => {
        sampleCalls += 1;
        return new Map(baseTree);
      },
    });

    try {
      monitor.ingestHostMetrics(makeHostReport(clockMs));
      clockMs += 1_000;
      monitor.ingestHostMetrics(makeHostReport(clockMs));

      // Cold cache background status bar poll (`forceRefresh: false`) MUST NOT skip OS tree sampling!
      const snap = await monitor.getResources({ forceRefresh: false });
      NodeAssert.equal(sampleCalls, 1);
      NodeAssert.equal(snap.hostMetricsSource, "hybrid");
      NodeAssert.equal(snap.coreServer?.pid, 4001);
      NodeAssert.equal(snap.coreServer?.cpuPercent, 4.5);
      NodeAssert.equal(snap.coreServer?.memoryBytes, 210_000_000);

      // Verify all depth 1/2/3 descendants under corePid are present and deduplicated
      const pids = snap.processes.map((entry) => entry.pid);
      NodeAssert.equal(
        new Set(pids).size,
        pids.length,
        "Processes list must contain zero duplicate PIDs",
      );
      for (const expectedPid of [4000, 4002, NodeProcess.pid, 4001, 4010, 4020, 4030]) {
        NodeAssert.ok(pids.includes(expectedPid), `Missing expected PID ${expectedPid}`);
      }
      NodeAssert.equal(snap.activeAgentCount, 1);
      NodeAssert.equal(snap.activeTerminalCount, 2);

      // On Windows, Electron processes must use Private Working Set (85MB + 165MB = 250MB), not 900MB!
      const expectedDesktopMem = NodeProcess.platform === "win32" ? 250_000_000 : 900_000_000;
      NodeAssert.equal(snap.desktop?.memoryBytes, expectedDesktopMem);
      const expectedTotalMem =
        expectedDesktopMem + 60_000_000 + 210_000_000 + 320_000_000 + 140_000_000 + 25_000_000;
      NodeAssert.equal(snap.totalMemoryBytes, expectedTotalMem);

      // Total CPU% = clamped 1-decimal sum of unique processEntries (including corePid + depth-3 children)
      const sumUniqueCpu =
        Math.round(snap.processes.reduce((acc, p) => acc + (p.cpuPercent ?? 0), 0) * 10) / 10;
      NodeAssert.equal(snap.totalCpuPercent, sumUniqueCpu);
      NodeAssert.ok(
        snap.totalCpuPercent !== null && snap.totalCpuPercent >= 19.5,
        `Expected totalCpuPercent >= 19.5 across Electron + corePid + depth-3 children, got ${String(snap.totalCpuPercent)}`,
      );
    } finally {
      monitor.stop();
      await pool.dispose();
    }
  },
);

NodeTest.test(
  "forceRefresh: false with hostReport refreshes process tree after TTL expiry instead of dropping corePid and picks up new Agent descendants",
  async () => {
    let clockMs = BASE_EPOCH_MS;
    const pool = new PersistentPtyPool();
    let sampleCount = 0;

    const monitor = new ResourceMonitorService({
      ptyPool: pool,
      mainPid: 4000,
      treeCacheTtlMs: 5_000,
      now: () => clockMs,
      sampleProcessTree: async () => {
        sampleCount += 1;
        const entries = new Map<number, OsProcessSnapshotEntry>([
          [
            4000,
            {
              pid: 4000,
              parentPid: 1,
              processName: "Prismux.exe",
              commandLine: "Prismux.exe",
              memoryBytes: 80_000_000,
              privateWorkingSetBytes: 80_000_000,
              privateMemoryBytes: 100_000_000,
              cpuSeconds: 2.0,
              cpuPercent: 1.0,
            },
          ],
          [
            NodeProcess.pid,
            {
              pid: NodeProcess.pid,
              parentPid: 4000,
              processName: "node.exe",
              commandLine: "node apps/daemon/dist/cli.js",
              memoryBytes: 50_000_000,
              privateWorkingSetBytes: 50_000_000,
              privateMemoryBytes: 60_000_000,
              cpuSeconds: 1.0,
              cpuPercent: 0.2,
            },
          ],
          [
            4001,
            {
              pid: 4001,
              parentPid: 4000,
              processName: "node.exe",
              commandLine: "node apps/server/dist/index.mjs",
              memoryBytes: sampleCount === 1 ? 180_000_000 : 220_000_000,
              privateWorkingSetBytes: sampleCount === 1 ? 180_000_000 : 220_000_000,
              privateMemoryBytes: 240_000_000,
              cpuSeconds: 10.0,
              cpuPercent: sampleCount === 1 ? 2.5 : 5.5,
            },
          ],
          [
            4010,
            {
              pid: 4010,
              parentPid: 4001,
              processName: "node.exe",
              commandLine: "node @openai/codex/bin/codex.js",
              memoryBytes: 260_000_000,
              privateWorkingSetBytes: 260_000_000,
              privateMemoryBytes: 300_000_000,
              cpuSeconds: 15.0,
              cpuPercent: 4.0,
            },
          ],
        ]);

        // On the refreshed pass after TTL expiry, a new grandchild agent process appears
        if (sampleCount >= 2) {
          entries.set(4021, {
            pid: 4021,
            parentPid: 4010,
            processName: "node.exe",
            commandLine: "node @anthropic-ai/claude-code/cli.js",
            memoryBytes: 310_000_000,
            privateWorkingSetBytes: 310_000_000,
            privateMemoryBytes: 350_000_000,
            cpuSeconds: 4.0,
            cpuPercent: 7.2,
          });
        }
        return entries;
      },
    });

    try {
      monitor.ingestHostMetrics(makeHostReport(clockMs));
      clockMs += 1_000;
      monitor.ingestHostMetrics(makeHostReport(clockMs));

      // Pass 1: cold cache populates tree
      const snap1 = await monitor.getResources({ forceRefresh: false });
      NodeAssert.equal(sampleCount, 1);
      NodeAssert.equal(snap1.coreServer?.cpuPercent, 2.5);
      NodeAssert.equal(snap1.coreServer?.memoryBytes, 180_000_000);
      NodeAssert.equal(snap1.activeAgentCount, 1);

      // Pass 2: poll within 5s TTL hits cache and preserves corePid + agent
      clockMs += 2_000;
      const snapCached = await monitor.getResources({ forceRefresh: false });
      NodeAssert.equal(sampleCount, 1);
      NodeAssert.equal(snapCached.coreServer?.cpuPercent, 2.5);
      NodeAssert.equal(snapCached.activeAgentCount, 1);

      // Advance past 5s TTL -> Pass 3 MUST refresh (never drop osTree to empty Map!)
      clockMs += 4_000;
      monitor.ingestHostMetrics(makeHostReport(clockMs));
      const snapRefreshed = await monitor.getResources({ forceRefresh: false });
      NodeAssert.equal(sampleCount, 2);
      NodeAssert.equal(snapRefreshed.hostMetricsSource, "hybrid");
      NodeAssert.equal(snapRefreshed.coreServer?.pid, 4001);
      NodeAssert.equal(snapRefreshed.coreServer?.cpuPercent, 5.5);
      NodeAssert.equal(snapRefreshed.coreServer?.memoryBytes, 220_000_000);
      NodeAssert.equal(snapRefreshed.activeAgentCount, 2);
      NodeAssert.ok(snapRefreshed.processes.some((entry) => entry.pid === 4021));
      NodeAssert.ok(snapRefreshed.totalMemoryBytes > snap1.totalMemoryBytes);
    } finally {
      monitor.stop();
      await pool.dispose();
    }
  },
);

NodeTest.test(
  "transient sampler error or empty return after TTL expiry preserves last valid cachedProcessTree instead of dropping corePid and Agents",
  async () => {
    let clockMs = BASE_EPOCH_MS;
    const pool = new PersistentPtyPool();
    let callIndex = 0;

    const makeValidTree = (coreCpu: number): Map<number, OsProcessSnapshotEntry> =>
      new Map<number, OsProcessSnapshotEntry>([
        [
          4000,
          {
            pid: 4000,
            parentPid: 1,
            processName: "Prismux.exe",
            commandLine: "Prismux.exe",
            memoryBytes: 90_000_000,
            privateWorkingSetBytes: 90_000_000,
            privateMemoryBytes: 110_000_000,
            cpuSeconds: 3.0,
            cpuPercent: 1.2,
          },
        ],
        [
          4001,
          {
            pid: 4001,
            parentPid: 4000,
            processName: "node.exe",
            commandLine: "node apps/server/dist/index.mjs",
            memoryBytes: 200_000_000,
            privateWorkingSetBytes: 200_000_000,
            privateMemoryBytes: 240_000_000,
            cpuSeconds: 11.0,
            cpuPercent: coreCpu,
          },
        ],
        [
          4010,
          {
            pid: 4010,
            parentPid: 4001,
            processName: "node.exe",
            commandLine: "node @anthropic-ai/claude-code/cli.js",
            memoryBytes: 340_000_000,
            privateWorkingSetBytes: 340_000_000,
            privateMemoryBytes: 400_000_000,
            cpuSeconds: 18.0,
            cpuPercent: 6.4,
          },
        ],
      ]);

    const monitor = new ResourceMonitorService({
      ptyPool: pool,
      mainPid: 4000,
      treeCacheTtlMs: 5_000,
      now: () => clockMs,
      sampleProcessTree: async () => {
        callIndex += 1;
        if (callIndex === 1) {
          return makeValidTree(3.8);
        }
        if (callIndex === 2) {
          throw new Error("Simulated transient WMI failure");
        }
        if (callIndex === 3) {
          return new Map();
        }
        return makeValidTree(8.1);
      },
    });

    try {
      monitor.ingestHostMetrics(makeHostReport(clockMs));
      clockMs += 1_000;
      monitor.ingestHostMetrics(makeHostReport(clockMs));

      // Call 1: valid tree cached
      const snap1 = await monitor.getResources({ forceRefresh: false });
      NodeAssert.equal(snap1.coreServer?.cpuPercent, 3.8);
      NodeAssert.equal(snap1.coreServer?.memoryBytes, 200_000_000);
      NodeAssert.equal(snap1.activeAgentCount, 1);

      // Advance past TTL -> Call 2 throws -> MUST preserve Call 1's valid tree!
      clockMs += 6_000;
      const snapAfterError = await monitor.getResources({ forceRefresh: false });
      NodeAssert.equal(callIndex, 2);
      NodeAssert.equal(snapAfterError.coreServer?.cpuPercent, 3.8);
      NodeAssert.equal(snapAfterError.coreServer?.memoryBytes, 200_000_000);
      NodeAssert.equal(snapAfterError.activeAgentCount, 1);
      NodeAssert.ok(snapAfterError.processes.some((entry) => entry.pid === 4010));

      // Call 3 returns empty Map -> STILL preserves Call 1's valid tree!
      const snapAfterEmpty = await monitor.getResources({ forceRefresh: false });
      NodeAssert.equal(callIndex, 3);
      NodeAssert.equal(snapAfterEmpty.coreServer?.cpuPercent, 3.8);
      NodeAssert.equal(snapAfterEmpty.activeAgentCount, 1);

      // Call 4 recovers with fresh metrics
      const snapRecovered = await monitor.getResources({ forceRefresh: false });
      NodeAssert.equal(callIndex, 4);
      NodeAssert.equal(snapRecovered.coreServer?.cpuPercent, 8.1);
    } finally {
      monitor.stop();
      await pool.dispose();
    }
  },
);

NodeTest.test(
  "NativeResourceMonitorClient reuses a single persistent protocol v3 sidecar across polls, classifies prismux-resource-monitor under core, and shuts down cleanly on monitor.stop()",
  async () => {
    let clockMs = BASE_EPOCH_MS;
    const tempDir = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "prismux-native-sidecar-test-"),
    );
    const logFile = NodePath.join(tempDir, "sidecar-events.jsonl");

    // Ephemeral TCP sentinel socket: closes immediately when the sidecar process terminates.
    let resolveSidecarExit!: () => void;
    const sidecarExitPromise = new Promise<void>((resolvePromise) => {
      resolveSidecarExit = resolvePromise;
    });
    const sentinelServer = NodeNet.createServer((socket) => {
      socket.on("error", () => {
        // Ignore ECONNRESET when the child process exits abruptly on Windows
      });
      socket.once("close", () => {
        resolveSidecarExit();
      });
    });
    await new Promise<void>((resolveListen) => {
      sentinelServer.listen(0, "127.0.0.1", () => resolveListen());
    });
    const addr = sentinelServer.address();
    NodeAssert.ok(addr !== null && typeof addr !== "string");
    const sentinelPort = addr.port;

    // Fake protocol v3 sidecar speaking exact NDJSON commands: hello, configure, setExternalProcesses, sampleNow, shutdown.
    const fakeSidecarScript = `
      const fs = require("node:fs");
      const net = require("node:net");
      const readline = require("node:readline");
      const logPath = process.argv[1];
      const daemonPid = Number(process.argv[2]);
      const sentinelPort = Number(process.argv[3]);
      const record = (obj) => fs.appendFileSync(logPath, JSON.stringify(obj) + "\\n");
      record({ event: "spawn", pid: process.pid });

      const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      const sentinel = net.createConnection({ host: "127.0.0.1", port: sentinelPort });
      sentinel.once("connect", () => {
        emit({
          version: 3,
          type: "hello",
          sidecarVersion: "0.1.0-test",
          sidecarPid: process.pid,
          platform: process.platform,
          arch: process.arch,
          capabilities: {
            cumulativeCpuTime: true,
            currentCpuPercent: true,
            residentMemory: true,
            virtualMemory: true,
            ioBytes: true,
            processStartTime: true,
            processTree: true,
          },
        });
      });

      let seq = 0;
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        record({ event: "cmd", type: msg.type, rootPid: msg.rootPid, externalCount: (msg.externalProcesses || msg.processes || []).length });
        if (msg.type === "sampleNow") {
          seq += 1;
          const coreCpu = seq === 1 ? 3.5 : 6.25;
          const agentCpu = seq === 1 ? 5.25 : 8.75;
          emit({
            version: 3,
            type: "snapshot",
            sequence: seq,
            sampledAtUnixMs: 1760000000000 + seq * 1000,
            collectionDurationMicros: 1200,
            scannedProcessCount: 8,
            retainedProcessCount: 7,
            inaccessibleProcessCount: 0,
            requestId: msg.requestId,
            externalProcesses: [],
            processes: [
              {
                pid: 4000,
                ppid: 1,
                startTimeMs: 1000,
                runTimeMs: 10000,
                name: "Prismux.exe",
                command: "Prismux.exe",
                status: "Run",
                cpuPercent: 1.2,
                cpuTimeMs: 2000,
                residentBytes: 90000000,
                virtualBytes: 120000000,
                ioReadBytes: 0,
                ioWriteBytes: 0,
                ioSemantics: "all-io",
              },
              {
                pid: 4002,
                ppid: 4000,
                startTimeMs: 1000,
                runTimeMs: 10000,
                name: "Prismux.exe",
                command: "Prismux.exe --type=renderer",
                status: "Run",
                cpuPercent: 2.5,
                cpuTimeMs: 4000,
                residentBytes: 150000000,
                virtualBytes: 220000000,
                ioReadBytes: 0,
                ioWriteBytes: 0,
                ioSemantics: "all-io",
              },
              {
                pid: daemonPid,
                ppid: 4000,
                startTimeMs: 1000,
                runTimeMs: 10000,
                name: "node.exe",
                command: "node apps/daemon/dist/cli.js",
                status: "Run",
                cpuPercent: 0.4,
                cpuTimeMs: 1000,
                residentBytes: 55000000,
                virtualBytes: 80000000,
                ioReadBytes: 0,
                ioWriteBytes: 0,
                ioSemantics: "all-io",
              },
              {
                pid: process.pid,
                ppid: daemonPid,
                startTimeMs: 2000,
                runTimeMs: 5000,
                name: "prismux-resource-monitor.exe",
                command: "prismux-resource-monitor.exe",
                status: "Run",
                cpuPercent: 0.1,
                cpuTimeMs: 100,
                residentBytes: 6000000,
                virtualBytes: 12000000,
                ioReadBytes: 0,
                ioWriteBytes: 0,
                ioSemantics: "all-io",
              },
              {
                pid: 4001,
                ppid: 4000,
                startTimeMs: 1000,
                runTimeMs: 10000,
                name: "node.exe",
                command: "node apps/server/dist/index.mjs",
                status: "Run",
                cpuPercent: coreCpu,
                cpuTimeMs: 15000 + seq * 500,
                residentBytes: 195000000,
                virtualBytes: 260000000,
                ioReadBytes: 0,
                ioWriteBytes: 0,
                ioSemantics: "all-io",
              },
              {
                pid: 4010,
                ppid: 4001,
                startTimeMs: 1500,
                runTimeMs: 8000,
                name: "node.exe",
                command: "node @anthropic-ai/claude-code/cli.js",
                status: "Run",
                cpuPercent: agentCpu,
                cpuTimeMs: 22000 + seq * 900,
                residentBytes: 310000000,
                virtualBytes: 380000000,
                ioReadBytes: 0,
                ioWriteBytes: 0,
                ioSemantics: "all-io",
              },
              {
                pid: 4020,
                ppid: 4010,
                startTimeMs: 1800,
                runTimeMs: 6000,
                name: "node.exe",
                command: "node @openai/codex/bin/codex.js",
                status: "Run",
                cpuPercent: 2.1,
                cpuTimeMs: 8000,
                residentBytes: 145000000,
                virtualBytes: 190000000,
                ioReadBytes: 0,
                ioWriteBytes: 0,
                ioSemantics: "all-io",
              },
            ],
          });
        } else if (msg.type === "shutdown") {
          record({ event: "shutdown-ack" });
          sentinel.end(() => process.exit(0));
        }
      });
    `;

    const pool = new PersistentPtyPool();
    const nativeClient = new NativeResourceMonitorClient({
      binaryPath: NodeProcess.execPath,
      commandArgs: [
        "-e",
        fakeSidecarScript,
        logFile,
        String(NodeProcess.pid),
        String(sentinelPort),
      ],
      handshakeTimeoutMs: 3_000,
      now: () => clockMs,
    });
    const monitor = new ResourceMonitorService({
      ptyPool: pool,
      mainPid: 4000,
      treeCacheTtlMs: 5_000,
      now: () => clockMs,
      nativeMonitorClient: nativeClient,
    });

    let sidecarPid: number | null = null;
    try {
      monitor.ingestHostMetrics(makeHostReport(clockMs));
      clockMs += 1_000;
      monitor.ingestHostMetrics(makeHostReport(clockMs));

      // Poll 1: spawns single persistent sidecar lazily -> hello -> configure -> sampleNow
      const snap1 = await monitor.getResources({ forceRefresh: false });
      sidecarPid = nativeClient.getSidecarPid();
      NodeAssert.ok(typeof sidecarPid === "number" && sidecarPid > 0, "Expected real sidecar PID");
      NodeAssert.equal(nativeClient.isAvailable(), true);
      NodeAssert.equal(snap1.hostMetricsSource, "hybrid");
      NodeAssert.equal(snap1.coreServer?.pid, 4001);
      NodeAssert.equal(snap1.coreServer?.cpuPercent, 3.5);
      NodeAssert.equal(snap1.coreServer?.memoryBytes, 195_000_000);
      NodeAssert.equal(snap1.activeAgentCount, 2);

      // Sidecar itself must be classified under core ("Prismux Resource Monitor"), NEVER terminal!
      const sidecarEntry = snap1.processes.find((entry) => entry.pid === sidecarPid);
      NodeAssert.ok(sidecarEntry !== undefined, "Sidecar entry should be present in process list");
      NodeAssert.equal(sidecarEntry.role, "daemon");
      NodeAssert.equal(sidecarEntry.category, "core");
      NodeAssert.equal(sidecarEntry.name, "Prismux Resource Monitor");
      NodeAssert.equal(snap1.activeTerminalCount, 0);

      // Also verify classifyOsProcessEntry directly for Unix binary name without .exe
      NodeAssert.deepEqual(
        classifyOsProcessEntry(
          { pid: 7777, processName: "prismux-resource-monitor", commandLine: null },
          { daemonPid: NodeProcess.pid, mainPid: 4000, corePid: 4001 },
        ),
        { role: "daemon", category: "core", name: "Prismux Resource Monitor" },
      );

      // Advance clock past TTL and push a new Electron helper PID to trigger setExternalProcesses
      clockMs += 6_000;
      monitor.ingestHostMetrics(
        makeHostReport(clockMs, {
          electronProcesses: [
            ...makeHostReport(clockMs).electronProcesses,
            {
              pid: 4003,
              type: "GPU",
              cpuPercent: 0.9,
              workingSetBytes: 120_000_000,
            },
          ],
        }),
      );

      // Poll 2 after TTL expiry: reuses SAME sidecar, sends setExternalProcesses + sampleNow
      const snap2 = await monitor.getResources({ forceRefresh: false });
      NodeAssert.equal(nativeClient.getSidecarPid(), sidecarPid);
      NodeAssert.equal(snap2.coreServer?.cpuPercent, 6.25);
      const claudeProc = snap2.processes.find((entry) => entry.pid === 4010);
      NodeAssert.equal(claudeProc?.cpuPercent, 8.75);
      NodeAssert.equal(claudeProc?.memoryBytes, 310_000_000);

      // Stop monitor -> must send shutdown and exit sidecar cleanly (awaited via sentinel socket close)
      monitor.stop();
      NodeAssert.equal(nativeClient.isAvailable(), false);
      NodeAssert.equal(nativeClient.getSidecarPid(), null);

      await sidecarExitPromise;

      const events = (await NodeFSP.readFile(logFile, "utf8"))
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as Record<string, unknown>);

      const spawns = events.filter((e) => e["event"] === "spawn");
      NodeAssert.equal(spawns.length, 1, "Persistent sidecar must be spawned exactly once");
      NodeAssert.ok(
        events.some((e) => e["event"] === "cmd" && e["type"] === "configure"),
        "Expected initial configure command",
      );
      NodeAssert.ok(
        events.some((e) => e["event"] === "cmd" && e["type"] === "setExternalProcesses"),
        "Expected setExternalProcesses command when root PIDs changed",
      );
      NodeAssert.equal(
        events.filter((e) => e["event"] === "cmd" && e["type"] === "sampleNow").length,
        2,
        "Expected 2 sampleNow commands across 2 non-cached polls",
      );
      NodeAssert.ok(
        events.some((e) => e["event"] === "shutdown-ack"),
        "Expected clean shutdown acknowledgement on monitor.stop()",
      );
    } finally {
      monitor.stop();
      sentinelServer.close();
      if (sidecarPid !== null && isProcessAlive(sidecarPid)) {
        try {
          NodeProcess.kill(sidecarPid, "SIGKILL");
        } catch {
          // Ignore exit race
        }
      }
      await pool.dispose();
      await NodeFSP.rm(tempDir, { recursive: true, force: true });
    }
  },
);

NodeTest.test(
  "when native binary is unavailable, ResourceMonitorService seamlessly falls back without dropping corePid and descendants",
  async () => {
    let clockMs = BASE_EPOCH_MS;
    const pool = new PersistentPtyPool();
    let binaryProbeCalls = 0;
    let fallbackCalls = 0;

    const unavailableNativeClient = new NativeResourceMonitorClient({
      resolveBinary: async () => {
        binaryProbeCalls += 1;
        return null;
      },
      missingBinaryCooldownMs: 60_000,
      now: () => clockMs,
    });

    const monitor = new ResourceMonitorService({
      ptyPool: pool,
      mainPid: 4000,
      treeCacheTtlMs: 5_000,
      now: () => clockMs,
      nativeMonitorClient: unavailableNativeClient,
      sampleProcessTree: async () => {
        fallbackCalls += 1;
        return new Map<number, OsProcessSnapshotEntry>([
          [
            4000,
            {
              pid: 4000,
              parentPid: 1,
              processName: "Prismux.exe",
              commandLine: "Prismux.exe",
              memoryBytes: 88_000_000,
              privateWorkingSetBytes: 88_000_000,
              privateMemoryBytes: 110_000_000,
              cpuSeconds: 3.0,
              cpuPercent: 1.2,
            },
          ],
          [
            4001,
            {
              pid: 4001,
              parentPid: 4000,
              processName: "node.exe",
              commandLine: "node apps/server/dist/index.mjs",
              memoryBytes: 190_000_000,
              privateWorkingSetBytes: 190_000_000,
              privateMemoryBytes: 240_000_000,
              cpuSeconds: 10.0,
              cpuPercent: 4.1,
            },
          ],
          [
            4010,
            {
              pid: 4010,
              parentPid: 4001,
              processName: "node.exe",
              commandLine: "node @anthropic-ai/claude-code/cli.js",
              memoryBytes: 280_000_000,
              privateWorkingSetBytes: 280_000_000,
              privateMemoryBytes: 330_000_000,
              cpuSeconds: 16.0,
              cpuPercent: 5.9,
            },
          ],
        ]);
      },
    });

    try {
      monitor.ingestHostMetrics(makeHostReport(clockMs));
      clockMs += 1_000;
      monitor.ingestHostMetrics(makeHostReport(clockMs));

      // Pass 1: native returns null -> cooldown active -> seamless fallback captures corePid + Agent!
      const snap1 = await monitor.getResources({ forceRefresh: false });
      NodeAssert.equal(binaryProbeCalls, 1);
      NodeAssert.equal(fallbackCalls, 1);
      NodeAssert.equal(unavailableNativeClient.isAvailable(), false);
      NodeAssert.equal(unavailableNativeClient.getSidecarPid(), null);
      NodeAssert.equal(snap1.hostMetricsSource, "hybrid");
      NodeAssert.equal(snap1.coreServer?.pid, 4001);
      NodeAssert.equal(snap1.coreServer?.cpuPercent, 4.1);
      NodeAssert.equal(snap1.coreServer?.memoryBytes, 190_000_000);
      NodeAssert.equal(snap1.activeAgentCount, 1);
      NodeAssert.ok(snap1.processes.some((entry) => entry.pid === 4010));

      // Pass 2 after TTL expiry (still inside 60s missing-binary cooldown): avoids re-probing binary, fallback still runs!
      clockMs += 6_000;
      const snap2 = await monitor.getResources({ forceRefresh: false });
      NodeAssert.equal(
        binaryProbeCalls,
        1,
        "Expected 60s missing-binary cooldown to avoid re-probing",
      );
      NodeAssert.equal(fallbackCalls, 2);
      NodeAssert.equal(snap2.coreServer?.pid, 4001);
      NodeAssert.equal(snap2.activeAgentCount, 1);
    } finally {
      monitor.stop();
      await pool.dispose();
    }
  },
);
