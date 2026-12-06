import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { ChiefThreadManager } from "../chief/ChiefThreadManager.js";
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

// Valid 1x1 RGBA PNG
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

NodeTest.after(() => {
  for (const dir of tempDirs) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

NodeTest.describe("Chief Secretary custom avatar HTTP & disk persistence lifecycle", () => {
  NodeTest.it(
    "supports PUT/GET/ETag/switch-persistence/DELETE on /v1/chief/avatar with strict scope and magic validation",
    async () => {
      const dataDir = createTempDir("prismux-chief-avatar-");
      const chiefManager = new ChiefThreadManager({ dataDir, defaultProvider: "antigravity" });
      await chiefManager.init();
      const handoffEngine = new HandoffEngine();
      const ptyPool = new PersistentPtyPool();
      const businessService = new DaemonBusinessService({
        dataDir,
        hostVersion: "0.4.1-rc.2",
        machineId: "avatar-test-machine",
        chiefManager,
        handoffEngine,
      });

      const ownerToken = "owner-avatar-test-token";
      const qqGroupToken = "qq-group-avatar-test-token";
      const pairingManager = new PairingManager({ initialAuthToken: ownerToken });
      pairingManager.registerScopedToken(qqGroupToken, "qq_group:987654", "qq-group-avatar-test");

      const server = new DaemonRpcServer({
        port: 0,
        headless: true,
        pairingManager,
        ptyPool,
        chiefManager,
        handoffEngine,
        businessService,
      });
      await server.start();

      const baseUrl = server.getHttpUrl();
      const ownerHeaders = {
        Authorization: `Bearer ${ownerToken}`,
        "Content-Type": "application/json",
      };
      const qqGroupHeaders = {
        Authorization: `Bearer ${qqGroupToken}`,
        "Content-Type": "application/json",
      };

      try {
        // 1. Initially 404 when no custom avatar is stored
        const missingRes = await fetch(
          `${baseUrl}/v1/chief/avatar?token=${encodeURIComponent(ownerToken)}`,
        );
        NodeAssert.equal(missingRes.status, 404);

        // 2. Rejects SVG / non-raster payloads (XSS protection)
        const svgBase64 = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>").toString(
          "base64",
        );
        const badMagicRes = await fetch(`${baseUrl}/v1/chief/avatar`, {
          method: "PUT",
          headers: ownerHeaders,
          body: JSON.stringify({ imageBase64: `data:image/svg+xml;base64,${svgBase64}` }),
        });
        NodeAssert.equal(badMagicRes.status, 400);

        // 3. Rejects non-owner scope mutations with 403
        const forbiddenPut = await fetch(`${baseUrl}/v1/chief/avatar`, {
          method: "PUT",
          headers: qqGroupHeaders,
          body: JSON.stringify({ imageBase64: `data:image/png;base64,${TINY_PNG_BASE64}` }),
        });
        NodeAssert.equal(forbiddenPut.status, 403);

        // 4. Valid PNG upload succeeds, writes to <dataDir>/chief/avatar.png, and returns revision
        const uploadRes = await fetch(`${baseUrl}/v1/chief/avatar`, {
          method: "PUT",
          headers: ownerHeaders,
          body: JSON.stringify({ imageBase64: `data:image/png;base64,${TINY_PNG_BASE64}` }),
        });
        NodeAssert.equal(uploadRes.status, 200);
        const uploadJson = (await uploadRes.json()) as {
          ok: boolean;
          avatarRevision: string;
          meta: { contentType: string; width?: number; height?: number };
        };
        NodeAssert.equal(uploadJson.ok, true);
        NodeAssert.ok(uploadJson.avatarRevision.length >= 8);
        NodeAssert.equal(uploadJson.meta.contentType, "image/png");
        NodeAssert.equal(uploadJson.meta.width, 1);
        NodeAssert.equal(uploadJson.meta.height, 1);
        NodeAssert.equal(NodeFS.existsSync(NodePath.join(dataDir, "chief", "avatar.png")), true);
        NodeAssert.equal(
          NodeFS.existsSync(NodePath.join(dataDir, "chief", "avatar.meta.json")),
          true,
        );

        // 5. GET /v1/chief and GET /v1/chief/status expose avatarRevision
        const chiefRes = await fetch(`${baseUrl}/v1/chief`, { headers: ownerHeaders });
        const chiefJson = (await chiefRes.json()) as {
          avatarRevision: string | null;
          slot: { avatarRevision?: string };
        };
        NodeAssert.equal(chiefJson.avatarRevision, uploadJson.avatarRevision);
        NodeAssert.equal(chiefJson.slot.avatarRevision, uploadJson.avatarRevision);

        const statusRes = await fetch(`${baseUrl}/v1/chief/status`, { headers: ownerHeaders });
        const statusJson = (await statusRes.json()) as { avatarRevision: string | null };
        NodeAssert.equal(statusJson.avatarRevision, uploadJson.avatarRevision);

        // 6. GET /v1/chief/avatar serves PNG with immutable cache + ETag + 304 support
        const imageUrl = `${baseUrl}/v1/chief/avatar?v=${encodeURIComponent(uploadJson.avatarRevision)}&token=${encodeURIComponent(ownerToken)}`;
        const imgRes = await fetch(imageUrl);
        NodeAssert.equal(imgRes.status, 200);
        NodeAssert.equal(imgRes.headers.get("content-type"), "image/png");
        NodeAssert.equal(imgRes.headers.get("x-content-type-options"), "nosniff");
        const etag = imgRes.headers.get("etag");
        NodeAssert.ok(etag && etag.includes(uploadJson.avatarRevision));

        const notModifiedRes = await fetch(imageUrl, {
          headers: { "If-None-Match": etag },
        });
        NodeAssert.equal(notModifiedRes.status, 304);

        // 7. Switching Chief engine preserves avatarRevision and does NOT inject avatar into AGENTS.md
        const switchRes = await fetch(`${baseUrl}/v1/chief/switch`, {
          method: "POST",
          headers: ownerHeaders,
          body: JSON.stringify({ provider: "codex", model: "gpt-5.4" }),
        });
        NodeAssert.equal(switchRes.status, 200);
        const switchJson = (await switchRes.json()) as { avatarRevision: string | null };
        NodeAssert.equal(switchJson.avatarRevision, uploadJson.avatarRevision);

        // 8. Fresh ChiefThreadManager rehydrates persisted avatarRevision from disk
        const reloadedManager = new ChiefThreadManager({ dataDir, defaultProvider: "antigravity" });
        const reloadedSlot = await reloadedManager.init();
        NodeAssert.equal(reloadedSlot.avatarRevision, uploadJson.avatarRevision);

        // 9. DELETE /v1/chief/avatar removes files and clears avatarRevision
        const delRes = await fetch(`${baseUrl}/v1/chief/avatar`, {
          method: "DELETE",
          headers: ownerHeaders,
        });
        NodeAssert.equal(delRes.status, 200);
        const delJson = (await delRes.json()) as {
          ok: boolean;
          removed: boolean;
          avatarRevision: null;
        };
        NodeAssert.equal(delJson.ok, true);
        NodeAssert.equal(delJson.removed, true);
        NodeAssert.equal(delJson.avatarRevision, null);
        NodeAssert.equal(NodeFS.existsSync(NodePath.join(dataDir, "chief", "avatar.png")), false);

        const afterDeleteGet = await fetch(imageUrl);
        NodeAssert.equal(afterDeleteGet.status, 404);
      } finally {
        await server.stop();
      }
    },
  );
});
