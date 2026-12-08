import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { ChiefThreadManager } from "../chief/ChiefThreadManager.js";
import { CoreChiefBridgeClient } from "../chief/CoreChiefBridgeClient.js";
import { HandoffEngine } from "../handoff/HandoffEngine.js";
import { PersistentPtyPool } from "../pty/PersistentPtyPool.js";
import { DaemonBusinessService } from "../server/DaemonBusinessRoutes.js";
import { DaemonRpcServer } from "../server/DaemonRpcServer.js";
import { PairingManager } from "../server/PairingManager.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

NodeTest.after(() => {
  for (const dir of tempDirs) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

NodeTest.describe("Chief Secretary manual subagent deletion HTTP flow", () => {
  NodeTest.it(
    "enforces owner scope, protects chief main thread, and deletes subagents cleanly via DELETE /v1/chief/subagents/:threadId",
    async () => {
      const dataDir = createTempDir("prismux-chief-subagent-del-");
      const chiefManager = new ChiefThreadManager({ dataDir, defaultProvider: "antigravity" });
      await chiefManager.init();
      chiefManager.updateServerBinding({
        serverEnvironmentId: "env-local",
        serverProjectId: "proj-chief",
        serverThreadId: "thread-chief-main",
      });

      const subagents = [
        {
          threadId: "sub-dsh-1",
          projectId: "proj-chief",
          title: "DSH 小弟冒泡打招呼",
          status: "idle",
          provider: "dsh",
          model: "deepseek-v4",
          updatedAt: Date.now(),
        },
        {
          threadId: "sub-codex-2",
          projectId: "proj-other",
          title: "Codex 修复单测",
          status: "running",
          provider: "codex",
          model: "gpt-6.2-astra",
          updatedAt: Date.now(),
        },
      ];
      const deletedCalls: string[] = [];
      const coreToken = "core-secret-token";

      const mockCoreServer = NodeHttp.createServer(async (req, res) => {
        if (req.headers.authorization !== `Bearer ${coreToken}`) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
          return;
        }
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (req.method === "GET" && url.pathname === "/api/internal/chief/status") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              environmentId: "env-local",
              projectId: "proj-chief",
              threadId: "thread-chief-main",
              mainThreadRunning: false,
              activeSubagents: subagents,
              publicStatuses: [],
            }),
          );
          return;
        }
        if (req.method === "POST" && url.pathname === "/api/internal/chief/delete-subagent") {
          const chunks: Buffer[] = [];
          for await (const chunk of req) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { threadId?: string };
          const tid = body.threadId ?? "";
          deletedCalls.push(tid);
          if (tid === "unrelated-workspace-thread") {
            res.writeHead(403, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "目标会话不属于主秘书子代理，拒绝删除。" }));
            return;
          }
          const idx = subagents.findIndex((item) => item.threadId === tid);
          const alreadyDeleted = idx < 0;
          if (idx >= 0) {
            subagents.splice(idx, 1);
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              threadId: tid,
              deleted: true,
              alreadyDeleted,
              deletedThreadIds: alreadyDeleted ? [] : [tid],
            }),
          );
          return;
        }
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "not found" }));
      });

      await new Promise<void>((resolve) => mockCoreServer.listen(0, "127.0.0.1", () => resolve()));
      const coreAddr = mockCoreServer.address();
      NodeAssert.ok(coreAddr && typeof coreAddr === "object");
      const coreHttpUrl = `http://127.0.0.1:${coreAddr.port}`;

      const coreChiefBridge = new CoreChiefBridgeClient({ coreHttpUrl, coreToken });
      const handoffEngine = new HandoffEngine();
      const ptyPool = new PersistentPtyPool();
      const businessService = new DaemonBusinessService({
        dataDir,
        hostVersion: "0.4.7-rc.4",
        machineId: "subagent-delete-test",
        chiefManager,
        handoffEngine,
      });

      const ownerToken = "owner-subagent-del-token";
      const qqGroupToken = "qq-group-subagent-del-token";
      const pairingManager = new PairingManager({ initialAuthToken: ownerToken });
      pairingManager.registerScopedToken(qqGroupToken, "qq_group:123456", "qq-group-test");

      const daemonServer = new DaemonRpcServer({
        port: 0,
        headless: true,
        pairingManager,
        ptyPool,
        chiefManager,
        handoffEngine,
        businessService,
        coreChiefBridge,
      });
      await daemonServer.start();
      const baseUrl = daemonServer.getHttpUrl();

      try {
        // 1. Non-owner scope must be rejected with 403
        const forbidden = await fetch(`${baseUrl}/v1/chief/subagents/sub-dsh-1`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${qqGroupToken}` },
        });
        NodeAssert.equal(forbidden.status, 403);
        NodeAssert.equal(deletedCalls.length, 0);

        // 2. Chief persistent main thread must never be deleted via subagent endpoint (400)
        const mainBlocked = await fetch(`${baseUrl}/v1/chief/subagents/thread-chief-main`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${ownerToken}` },
        });
        NodeAssert.equal(mainBlocked.status, 400);
        NodeAssert.equal(deletedCalls.length, 0);

        // 3. Unrelated workspace thread rejected by server returns 403 cleanly
        const unrelatedBlocked = await fetch(
          `${baseUrl}/v1/chief/subagents/unrelated-workspace-thread`,
          {
            method: "DELETE",
            headers: { Authorization: `Bearer ${ownerToken}` },
          },
        );
        NodeAssert.equal(unrelatedBlocked.status, 403);

        // 4. Legitimate subagent deletion succeeds and returns refreshed activeSubagents
        const delRes = await fetch(`${baseUrl}/v1/chief/subagents/sub-dsh-1`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${ownerToken}` },
        });
        NodeAssert.equal(delRes.status, 200);
        const delJson = (await delRes.json()) as {
          ok: boolean;
          threadId: string;
          deleted: boolean;
          activeSubagents: Array<{ threadId: string }>;
        };
        NodeAssert.equal(delJson.ok, true);
        NodeAssert.equal(delJson.threadId, "sub-dsh-1");
        NodeAssert.equal(delJson.deleted, true);
        NodeAssert.deepEqual(
          delJson.activeSubagents.map((item) => item.threadId),
          ["sub-codex-2"],
        );

        // 5. Subsequent GET /v1/chief/status reflects removal permanently
        const statusRes = await fetch(`${baseUrl}/v1/chief/status`, {
          headers: { Authorization: `Bearer ${ownerToken}` },
        });
        NodeAssert.equal(statusRes.status, 200);
        const statusJson = (await statusRes.json()) as {
          activeSubagents: Array<{ threadId: string }>;
        };
        NodeAssert.deepEqual(
          statusJson.activeSubagents.map((item) => item.threadId),
          ["sub-codex-2"],
        );
      } finally {
        await daemonServer.stop();
        await new Promise<void>((resolve) => mockCoreServer.close(() => resolve()));
      }
    },
  );
});
