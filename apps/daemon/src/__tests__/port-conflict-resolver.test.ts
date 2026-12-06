import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import * as NodeNet from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { ChiefThreadManager } from "../chief/ChiefThreadManager.js";
import { CoreServerSupervisor } from "../core/CoreServerSupervisor.js";
import { PersistentPtyPool } from "../pty/PersistentPtyPool.js";
import { DaemonRpcServer } from "../server/DaemonRpcServer.js";
import { PairingManager } from "../server/PairingManager.js";
import { PortConflictResolver, classifyPortOccupant } from "../system/PortConflictResolver.js";
import {
  PortScannerService,
  type ProcessMetadata,
  type RawListeningSocket,
} from "../system/PortScannerService.js";

function reserveBusyPort(): Promise<{ server: NodeNet.Server; port: number }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = NodeNet.createServer();
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        rejectPromise(new Error("Failed to bind busy port."));
        return;
      }
      resolvePromise({ server, port: addr.port });
    });
  });
}

function closeServer(server: NodeNet.Server): Promise<void> {
  return new Promise((resolvePromise) => {
    server.close(() => resolvePromise());
  });
}

test("classifyPortOccupant protects system processes, active process tree, and third-party apps while identifying stale same-role processes", () => {
  const scanner = new PortScannerService({
    getProtectedPids: () => [99001],
  });
  const activeTree = new Set<number>([process.pid, process.ppid || 50000, 88001]);

  // 1. System PID <= 4
  const sys = classifyPortOccupant({
    role: "daemon",
    pid: 4,
    meta: { pid: 4, processName: "System" },
    portScannerService: scanner,
    activeTreePids: activeTree,
  });
  assert.equal(sys.classification, "system-protected");

  // 2. OS critical process (svchost / explorer)
  const svchost = classifyPortOccupant({
    role: "daemon",
    pid: 1234,
    meta: { pid: 1234, processName: "svchost.exe" },
    portScannerService: scanner,
    activeTreePids: activeTree,
  });
  assert.equal(svchost.classification, "system-protected");

  // 3. Active process tree (self & child of active tree)
  const selfOcc = classifyPortOccupant({
    role: "daemon",
    pid: process.pid,
    meta: {
      pid: process.pid,
      processName: "node.exe",
      commandLine: "node apps/daemon/dist/cli.js start",
    },
    portScannerService: scanner,
    activeTreePids: activeTree,
  });
  assert.equal(selfOcc.classification, "protected-prismux");

  const activeChildOcc = classifyPortOccupant({
    role: "daemon",
    pid: 88002,
    meta: {
      pid: 88002,
      parentPid: 88001,
      processName: "Prismux.exe",
      commandLine: "Prismux.exe resources\\prismux-daemon\\cli.js start",
    },
    portScannerService: scanner,
    activeTreePids: activeTree,
  });
  assert.equal(activeChildOcc.classification, "protected-prismux");

  // 4. Desktop GUI main process (no daemon/server script args) -> protected-prismux
  const desktopGui = classifyPortOccupant({
    role: "daemon",
    pid: 77771,
    meta: {
      pid: 77771,
      parentPid: 1000,
      processName: "Prismux.exe",
      executablePath: "C:\\Users\\Demo\\AppData\\Local\\Programs\\Prismux\\Prismux.exe",
      commandLine: '"C:\\Users\\Demo\\AppData\\Local\\Programs\\Prismux\\Prismux.exe"',
    },
    portScannerService: scanner,
    activeTreePids: activeTree,
  });
  assert.equal(desktopGui.classification, "protected-prismux");

  // 5. Detached stale prismux-daemon -> stale-same-role for daemon, protected-prismux for core-server
  const staleDaemonMeta: ProcessMetadata = {
    pid: 77772,
    parentPid: 1000,
    processName: "node.exe",
    commandLine: "node C:\\repo\\apps\\daemon\\dist\\cli.js start --headless --port 3774",
  };
  assert.equal(
    classifyPortOccupant({
      role: "daemon",
      pid: 77772,
      meta: staleDaemonMeta,
      portScannerService: scanner,
      activeTreePids: activeTree,
    }).classification,
    "stale-same-role",
  );
  assert.equal(
    classifyPortOccupant({
      role: "core-server",
      pid: 77772,
      meta: staleDaemonMeta,
      portScannerService: scanner,
      activeTreePids: activeTree,
    }).classification,
    "protected-prismux",
  );

  // 6. Detached stale prismux-server -> stale-same-role for core-server
  const staleServerMeta: ProcessMetadata = {
    pid: 77773,
    parentPid: 1000,
    processName: "node.exe",
    commandLine: "node C:\\repo\\apps\\server\\dist\\bin.mjs --port 3773",
  };
  assert.equal(
    classifyPortOccupant({
      role: "core-server",
      pid: 77773,
      meta: staleServerMeta,
      portScannerService: scanner,
      activeTreePids: activeTree,
    }).classification,
    "stale-same-role",
  );

  // 7. Third-party app (nginx / vite / python) -> third-party
  const thirdParty = classifyPortOccupant({
    role: "daemon",
    pid: 77774,
    meta: {
      pid: 77774,
      parentPid: 1000,
      processName: "python.exe",
      commandLine: "python -m http.server 3774",
    },
    portScannerService: scanner,
    activeTreePids: activeTree,
  });
  assert.equal(thirdParty.classification, "third-party");
});

test("PortConflictResolver gracefully terminates stale same-role daemon and reclaims requested port", async () => {
  let portReleased = false;
  const terminatedPids: number[] = [];

  const resolver = new PortConflictResolver({
    gracefulStopWaitMs: 600,
    pollIntervalMs: 20,
    probePortBindable: async (_host, port) => port !== 43210 || portReleased,
    scanListeningSockets: async (): Promise<RawListeningSocket[]> => [
      { pid: 55123, address: "127.0.0.1", port: 43210, protocol: "tcp" },
    ],
    inspectProcesses: async () =>
      new Map<number, ProcessMetadata>([
        [
          55123,
          {
            pid: 55123,
            parentPid: 999,
            processName: "node.exe",
            commandLine: "node resources/prismux-daemon/cli.js start --port 43210",
          },
        ],
      ]),
    terminateProcess: async (pid) => {
      terminatedPids.push(pid);
      portReleased = true;
    },
  });

  const res = await resolver.resolvePort({
    role: "daemon",
    host: "127.0.0.1",
    requestedPort: 43210,
  });

  assert.deepEqual(terminatedPids, [55123]);
  assert.equal(res.reassigned, false);
  assert.equal(res.action, "reclaimed-stale");
  assert.equal(res.requestedPort, 43210);
  assert.equal(res.resolvedPort, 43210);
  assert.equal(res.occupant?.pid, 55123);
  assert.match(res.message ?? "", /已优雅终止并回收端口/);
});

test("PortConflictResolver NEVER kills third-party processes and probes upward to the first free port", async () => {
  const terminatedPids: number[] = [];
  const busyPorts = new Set<number>([44100, 44101]);

  const resolver = new PortConflictResolver({
    probePortBindable: async (_host, port) => !busyPorts.has(port),
    scanListeningSockets: async (): Promise<RawListeningSocket[]> => [
      { pid: 66200, address: "127.0.0.1", port: 44100, protocol: "tcp" },
    ],
    inspectProcesses: async () =>
      new Map<number, ProcessMetadata>([
        [
          66200,
          {
            pid: 66200,
            parentPid: 1000,
            processName: "nginx.exe",
            commandLine: "nginx.exe -g daemon off;",
          },
        ],
      ]),
    terminateProcess: async (pid) => {
      terminatedPids.push(pid);
    },
  });

  const res = await resolver.resolvePort({
    role: "daemon",
    host: "127.0.0.1",
    requestedPort: 44100,
  });

  assert.deepEqual(terminatedPids, []);
  assert.equal(res.reassigned, true);
  assert.equal(res.action, "reassigned-fallback");
  assert.equal(res.requestedPort, 44100);
  assert.equal(res.resolvedPort, 44102);
  assert.equal(res.occupant?.classification, "third-party");
  assert.equal(res.occupant?.processName, "nginx.exe");
  assert.match(res.message ?? "", /nginx\.exe.*44102/);
});

test("DaemonRpcServer avoids third-party port conflict, binds fallback port, and exposes conflict notice on /health", async () => {
  const blocker = await reserveBusyPort();
  const dataDir = mkdtempSync(join(tmpdir(), "prismux-port-gov-daemon-"));
  const terminatedPids: number[] = [];

  const resolver = new PortConflictResolver({
    scanListeningSockets: async () => [
      { pid: 71001, address: "127.0.0.1", port: blocker.port, protocol: "tcp" },
    ],
    inspectProcesses: async () =>
      new Map<number, ProcessMetadata>([
        [
          71001,
          {
            pid: 71001,
            parentPid: 1000,
            processName: "custom-dev-server.exe",
            commandLine: "custom-dev-server --listen " + blocker.port,
          },
        ],
      ]),
    terminateProcess: async (pid) => {
      terminatedPids.push(pid);
    },
  });

  const ptyPool = new PersistentPtyPool();
  const chiefManager = new ChiefThreadManager({ dataDir });
  await chiefManager.init();
  const pairingManager = new PairingManager({ initialAuthToken: "port-gov-token" });
  const rpcServer = new DaemonRpcServer({
    host: "127.0.0.1",
    port: blocker.port,
    headless: true,
    ptyPool,
    chiefManager,
    pairingManager,
    portConflictResolver: resolver,
  });

  try {
    await rpcServer.start();
    assert.deepEqual(terminatedPids, []);
    const boundPort = rpcServer.getPort();
    assert.ok(
      boundPort > blocker.port,
      `Expected reassigned port > ${blocker.port}, got ${boundPort}`,
    );

    const resolution = rpcServer.getPortConflictResolution();
    assert.ok(resolution !== null);
    assert.equal(resolution.reassigned, true);
    assert.equal(resolution.requestedPort, blocker.port);
    assert.equal(resolution.resolvedPort, boundPort);

    const healthRes = await fetch(`${rpcServer.getHttpUrl()}/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as {
      ok: boolean;
      port?: number;
      portResolution?: { reassigned: boolean; requestedPort: number; resolvedPort: number };
      portConflictNotices?: string[];
    };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.port, boundPort);
    assert.equal(healthJson.portResolution?.reassigned, true);
    assert.equal(healthJson.portResolution?.requestedPort, blocker.port);
    assert.equal(healthJson.portResolution?.resolvedPort, boundPort);
    assert.ok(
      Array.isArray(healthJson.portConflictNotices) &&
        healthJson.portConflictNotices.some((msg) => msg.includes("custom-dev-server.exe")),
    );
  } finally {
    await rpcServer.stop();
    await ptyPool.dispose();
    await closeServer(blocker.server);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("CoreServerSupervisor reassigns port and rewrites --port & healthUrl when occupied by third-party process", async () => {
  const blocker = await reserveBusyPort();
  const terminatedPids: number[] = [];

  const resolver = new PortConflictResolver({
    scanListeningSockets: async () => [
      { pid: 72002, address: "127.0.0.1", port: blocker.port, protocol: "tcp" },
    ],
    inspectProcesses: async () =>
      new Map<number, ProcessMetadata>([
        [
          72002,
          {
            pid: 72002,
            parentPid: 1000,
            processName: "third-party-api.exe",
            commandLine: "third-party-api --port " + blocker.port,
          },
        ],
      ]),
    terminateProcess: async (pid) => {
      terminatedPids.push(pid);
    },
  });

  // Minimal inline Node HTTP server that reads --port from argv and exposes /health
  const inlineServerScript = [
    'const http = require("node:http");',
    'const idx = process.argv.indexOf("--port");',
    "const port = Number(process.argv[idx + 1]);",
    'const srv = http.createServer((req, res) => { res.writeHead(200); res.end("ok"); });',
    'srv.listen(port, "127.0.0.1");',
    'process.on("SIGTERM", () => srv.close(() => process.exit(0)));',
  ].join(" ");

  const supervisor = new CoreServerSupervisor({
    command: process.execPath,
    args: ["-e", inlineServerScript, "--", "--port", String(blocker.port)],
    host: "127.0.0.1",
    port: blocker.port,
    healthUrl: `http://127.0.0.1:${blocker.port}/health`,
    portConflictResolver: resolver,
    startTimeoutMs: 5_000,
    maxRestarts: 0,
  });

  const reassignedEvents: Array<{ requestedPort: number; resolvedPort: number }> = [];
  supervisor.on("portReassigned", (ev: { requestedPort: number; resolvedPort: number }) => {
    reassignedEvents.push(ev);
  });

  try {
    await supervisor.start();
    assert.deepEqual(terminatedPids, []);
    const status = supervisor.getStatus();
    assert.equal(status.state, "running");
    assert.ok(
      typeof status.resolvedPort === "number" && status.resolvedPort > blocker.port,
      `Expected core server resolvedPort > ${blocker.port}, got ${String(status.resolvedPort)}`,
    );
    assert.equal(status.portResolution?.reassigned, true);
    assert.equal(status.portResolution?.requestedPort, blocker.port);
    assert.equal(status.portResolution?.resolvedPort, status.resolvedPort);
    assert.equal(status.healthUrl, `http://127.0.0.1:${status.resolvedPort}/health`);
    assert.ok(status.portConflictNotice?.includes("third-party-api.exe"));
    assert.equal(reassignedEvents.length, 1);
    assert.equal(reassignedEvents[0]!.resolvedPort, status.resolvedPort);
  } finally {
    await supervisor.stop();
    await closeServer(blocker.server);
  }
});
