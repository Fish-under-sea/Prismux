import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import * as http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { resolveNeroNetWebUiOverlayBundle } from "../runtime/neronetPluginPack.js";
import { WslWebUiProxy } from "../runtime/wslBridge.js";
import {
  buildNativeNeroNetActionPolicy,
  buildNeroNetPackSnapshot,
  cleanupLegacyNeroNetResources,
  deployNeroNetPackToRuntime,
  injectOverlayIntoNeroNetHtml,
  loadBundledNeroNetPackManifest,
  NERONET_ACTION_NAME_RE,
  NERONET_INDEX_BACKUP_NAME,
  NERONET_OVERLAY_END_MARKER,
  NERONET_OVERLAY_START_MARKER,
  NERONET_VERSION,
  NeroNetRuntimeManager,
  parseNeroNetActionsPayload,
  QqLogRingBuffer,
  readNeroNetActionsState,
  resolveBundledNeroNetPackDir,
  restoreOriginalNeroNetPanel,
  stripOverlayFromNeroNetHtml,
  updateNeroNetActionsConfig,
  updateNeroNetPackConfig,
  WSL_NERONET_ACTIONS_DISPLAY_PATH,
} from "../index.js";

describe("@prismux/plugin-qq Module 8: NeroNet native schema sync, offline plugin pack, WebUI redesign & legacy cleanup", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("neronetActions emits strict NeroNet 2.1.1 { profiles, extraActions } schema, migrates legacy format, verifies live WebUI policy, and hard-locks web-credentials", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pmx-nn-schema-"));
    tempDirs.push(dir);
    const neronetWinDir = join(
      dir,
      "runtime-data",
      "runtimes",
      "neronet",
      `win-x64-${NERONET_VERSION}`,
    );
    const configDir = join(neronetWinDir, "data", "config");
    mkdirSync(configDir, { recursive: true });
    const actionsPath = join(configDir, "neronet-actions.json");

    // 1. WSL display path must match buildWslWorkdirGuardLines() ($HOME/.prismux-qq-wsl)
    assert.equal(
      WSL_NERONET_ACTIONS_DISPLAY_PATH,
      "~/.prismux-qq-wsl/neronet/data/config/neronet-actions.json",
    );

    // 2. Legacy format read detection & lossless migration
    writeFileSync(
      actionsPath,
      JSON.stringify(
        {
          schema: 1,
          updatedBy: "prismux-plugin-qq",
          updatedAt: "2026-12-01T00:00:00.000Z",
          categories: {
            "group-notice": true,
            "file-ops": true,
            "friend-ops": false,
            "group-admin": false,
            "message-extended": true,
            "web-credentials": false,
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const legacyRead = await readNeroNetActionsState({
      mode: "win-local",
      pluginDataDir: dir,
      neronetWinDir,
    });
    assert.equal(legacyRead.found, true);
    assert.equal(legacyRead.legacyFormatDetected, true);
    assert.equal(legacyRead.categories["group-notice"], true);
    assert.equal(legacyRead.categories["file-ops"], true);
    assert.equal(legacyRead.categories["message-extended"], true);
    assert.equal(legacyRead.categories["group-admin"], false);

    // 3. Updating migrates strictly to NeroNet 2.1.1 native { profiles, extraActions } with ZERO unknown keys
    const migrated = await updateNeroNetActionsConfig({
      mode: "win-local",
      pluginDataDir: dir,
      neronetWinDir,
      patch: { "friend-ops": true },
    });
    assert.equal(migrated.legacyFormatDetected, false);
    const diskObj = JSON.parse(readFileSync(actionsPath, "utf8")) as Record<string, unknown>;
    assert.deepEqual(Object.keys(diskObj).sort(), ["extraActions", "profiles"]);
    assert.deepEqual(diskObj["profiles"], ["group-files", "group-notice", "requests"]);
    const extras = diskObj["extraActions"] as string[];
    assert.ok(extras.includes("upload_private_file"));
    assert.ok(extras.includes("upload_group_file"));
    assert.ok(extras.includes("set_msg_emoji_like"));
    assert.ok(extras.includes("send_poke"));
    for (const act of extras) {
      assert.match(
        act,
        NERONET_ACTION_NAME_RE,
        `extraAction "${act}" must match NeroNet 2.1.1 ACTION_NAME`,
      );
    }

    // 4. Hard security guard forbids web-credentials and cookie/csrf actions
    await assert.rejects(
      () =>
        updateNeroNetActionsConfig({
          mode: "win-local",
          pluginDataDir: dir,
          neronetWinDir,
          patch: { "web-credentials": true },
        }),
      /NERONET_WEB_CREDENTIALS_FORBIDDEN/,
    );
    await assert.rejects(
      () =>
        updateNeroNetActionsConfig({
          mode: "win-local",
          pluginDataDir: dir,
          neronetWinDir,
          patch: {},
          extraActionsOverride: ["get_cookies"],
        }),
      /NERONET_WEB_CREDENTIALS_FORBIDDEN/,
    );

    const parsedManualRisk = parseNeroNetActionsPayload(
      JSON.stringify({
        profiles: ["group-notice", "web-credentials"],
        extraActions: ["get_csrf_token"],
      }),
    );
    assert.equal(parsedManualRisk.webCredentialsRiskDetected, true);
    const sanitizedPolicy = buildNativeNeroNetActionPolicy(parsedManualRisk.categories, [
      "get_csrf_token",
      "get_cookies",
    ]);
    assert.equal(sanitizedPolicy.profiles.includes("web-credentials"), false);
    assert.equal(sanitizedPolicy.extraActions.includes("get_csrf_token"), false);

    // 5. Live WebUI /api/neronet/action-policy probe verifies real-time sync state
    const server = http.createServer((req, res) => {
      if (req.url === "/api/neronet/action-policy") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            restricted: true,
            file: "neronet-actions.json",
            profiles: ["group-files", "group-notice", "requests"],
            enabled: [
              "_get_group_notice",
              "_send_group_notice",
              "_del_group_notice",
              "upload_private_file",
              "upload_group_file",
              "get_file",
              "download_file",
              "set_msg_emoji_like",
              "send_poke",
              "get_msg",
              "get_forward_msg",
              "send_group_forward_msg",
              "send_private_forward_msg",
              "send_forward_msg",
              "get_group_msg_history",
              "delete_msg",
              "set_essence_msg",
              "delete_essence_msg",
              "mark_msg_as_read",
              "set_group_reaction",
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    try {
      const syncedState = await readNeroNetActionsState({
        mode: "win-local",
        pluginDataDir: dir,
        neronetWinDir,
        webUiBaseUrl: `http://127.0.0.1:${addr.port}`,
      });
      assert.equal(syncedState.livePolicySynced, true);
      assert.equal(syncedState.needsRestart, false);
      assert.deepEqual(syncedState.liveProfiles, ["group-files", "group-notice", "requests"]);
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  test("offline bundled neronet-pack deploys cleanly, supports toggle/reorder/position, injects WebUI overlay idempotently, and restores original panel", async () => {
    // 1. Verify bundled offline assets inside @prismux/plugin-qq
    const packDir = resolveBundledNeroNetPackDir();
    const loaded = loadBundledNeroNetPackManifest(packDir);
    assert.equal(loaded.available, true, `Expected bundled neronet-pack at ${packDir}`);
    assert.ok(loaded.manifest.plugins.length >= 7);
    const ids = loaded.manifest.plugins.map((p) => p.id);
    for (const requiredId of [
      "prismux-panel-sync",
      "prismux-group-notice",
      "prismux-file-ops",
      "prismux-message-ext",
      "prismux-sticker-media",
      "prismux-community-persona-guard",
      "prismux-group-admin",
    ]) {
      assert.ok(ids.includes(requiredId), `Missing bundled plugin module: ${requiredId}`);
      assert.equal(
        existsSync(join(packDir, "plugins", requiredId, "plugin.json")),
        true,
        `Missing plugin.json for ${requiredId}`,
      );
    }
    assert.equal(existsSync(join(packDir, "webui", "prismux-panel-overlay.css")), true);
    assert.equal(existsSync(join(packDir, "webui", "prismux-panel-overlay.js")), true);

    // 2. Prepare a mock NeroNet 2.1.1 runtime directory with original LICENSE, EULA.md, and webui/index.html
    const dir = mkdtempSync(join(tmpdir(), "pmx-nn-pack-"));
    tempDirs.push(dir);
    const neronetWinDir = join(
      dir,
      "runtime-data",
      "runtimes",
      "neronet",
      `win-x64-${NERONET_VERSION}`,
    );
    mkdirSync(join(neronetWinDir, "webui"), { recursive: true });
    mkdirSync(join(neronetWinDir, "data", "config"), { recursive: true });
    const origLicense =
      "PolyForm Noncommercial License 1.0.0\nRequired Notice: Copyright 2026 NeroNet 项目组\n";
    const origEula = "NeroNet EULA\n";
    const origIndexHtml =
      '<!doctype html><html lang="zh-CN"><head><title>NeroNet</title></head><body>\n    <div id="root"></div>\n  </body>\n</html>\n';
    writeFileSync(join(neronetWinDir, "LICENSE"), origLicense, "utf8");
    writeFileSync(join(neronetWinDir, "EULA.md"), origEula, "utf8");
    writeFileSync(join(neronetWinDir, "webui", "index.html"), origIndexHtml, "utf8");

    // 3. Controllable config: reorder, toggle plugin, switch panelPosition
    const snap1 = updateNeroNetPackConfig({
      pluginDataDir: dir,
      patch: {
        panelPosition: "sidebar",
        pluginToggle: { id: "prismux-group-admin", enabled: true },
        move: { id: "prismux-group-notice", direction: "up" },
      },
    });
    assert.equal(snap1.panelPosition, "sidebar");
    assert.equal(snap1.plugins[0]!.id, "prismux-group-notice");
    assert.equal(snap1.plugins.find((p) => p.id === "prismux-group-admin")?.enabled, true);

    // Simulate a legacy v0.3.5-rc.1 tampered webui/index.html + .bak + stray overlay files
    writeFileSync(join(neronetWinDir, "webui", NERONET_INDEX_BACKUP_NAME), origIndexHtml, "utf8");
    writeFileSync(
      join(neronetWinDir, "webui", "index.html"),
      injectOverlayIntoNeroNetHtml(origIndexHtml),
      "utf8",
    );
    writeFileSync(join(neronetWinDir, "webui", "prismux-panel-overlay.css"), "legacy", "utf8");

    // 4. Deploy offline to mock NeroNet runtime (must self-heal webui/index.html and NEVER tamper with it!)
    const deployed1 = await deployNeroNetPackToRuntime({
      mode: "win-local",
      pluginDataDir: dir,
      neronetWinDir,
    });
    assert.equal(deployed1.ok, true);
    assert.equal(deployed1.overlayInjected, true);
    assert.equal(deployed1.actionsSynced, true);
    assert.ok(deployed1.actionPolicy.profiles.includes("group-admin"));
    assert.ok(deployed1.actionPolicy.profiles.includes("group-notice"));
    assert.ok(deployed1.actionPolicy.profiles.includes("group-files"));
    assert.ok(deployed1.actionPolicy.profiles.includes("requests"));
    assert.equal(deployed1.actionPolicy.profiles.includes("web-credentials"), false);

    // Original LICENSE, EULA & webui/index.html stay 100% verbatim so NeroNet SHA256SUMS passes;
    // legacy .bak and stray webui/prismux-* files are cleaned automatically; pack assets live in data/
    assert.equal(readFileSync(join(neronetWinDir, "LICENSE"), "utf8"), origLicense);
    assert.equal(readFileSync(join(neronetWinDir, "EULA.md"), "utf8"), origEula);
    assert.equal(readFileSync(join(neronetWinDir, "webui", "index.html"), "utf8"), origIndexHtml);
    assert.equal(existsSync(join(neronetWinDir, "webui", NERONET_INDEX_BACKUP_NAME)), false);
    assert.equal(existsSync(join(neronetWinDir, "webui", "prismux-panel-overlay.css")), false);
    assert.equal(existsSync(join(neronetWinDir, "webui", "prismux-panel-overlay.js")), false);
    assert.equal(existsSync(join(neronetWinDir, "webui", "prismux-pack-state.json")), false);
    assert.equal(
      existsSync(
        join(neronetWinDir, "data", "prismux-plugins", "webui", "prismux-panel-overlay.css"),
      ),
      true,
    );
    assert.equal(
      existsSync(
        join(neronetWinDir, "data", "prismux-plugins", "webui", "prismux-panel-overlay.js"),
      ),
      true,
    );
    const stateJson = JSON.parse(
      readFileSync(join(neronetWinDir, "data", "prismux-plugins", "state.json"), "utf8"),
    ) as { panelPosition: string; plugins: Array<{ id: string }>; requiredNotice: string };
    assert.equal(stateJson.panelPosition, "sidebar");
    assert.equal(stateJson.plugins[0]!.id, "prismux-group-notice");
    assert.match(stateJson.requiredNotice, /Copyright 2026 NeroNet/);

    // 5. Proxy-layer zero-tampering HTML injection & live asset serving
    const mockUpstream = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(origIndexHtml);
    });
    await new Promise<void>((resolveListen) =>
      mockUpstream.listen(0, "127.0.0.1", () => resolveListen()),
    );
    const upstreamAddr = mockUpstream.address();
    assert.ok(upstreamAddr && typeof upstreamAddr === "object");
    const proxy = new WslWebUiProxy({
      upstreamPort: upstreamAddr.port,
      preferredLocalPort: 0,
      wslDistro: null,
      preferWslTunnel: false,
      overlayProvider: () => resolveNeroNetWebUiOverlayBundle(dir, packDir),
    });
    try {
      const localUrl = await proxy.start();
      const proxiedHtml = await (await fetch(`${localUrl}/`)).text();
      assert.ok(proxiedHtml.includes(NERONET_OVERLAY_START_MARKER));
      assert.ok(proxiedHtml.includes("/prismux-panel-overlay.css"));
      assert.ok(proxiedHtml.includes("/prismux-panel-overlay.js"));
      const proxiedState = (await (await fetch(`${localUrl}/prismux-pack-state.json`)).json()) as {
        panelPosition: string;
        plugins: Array<{ id: string }>;
      };
      assert.equal(proxiedState.panelPosition, "sidebar");
      assert.equal(proxiedState.plugins[0]!.id, "prismux-group-notice");
      const proxiedCss = await fetch(`${localUrl}/prismux-panel-overlay.css`);
      assert.equal(proxiedCss.status, 200);
      assert.match(proxiedCss.headers.get("content-type") ?? "", /text\/css/);

      // Pure HTML inject/strip roundtrip remains idempotent
      assert.equal(injectOverlayIntoNeroNetHtml(proxiedHtml), proxiedHtml);
      assert.equal(
        stripOverlayFromNeroNetHtml(proxiedHtml).includes(NERONET_OVERLAY_START_MARKER),
        false,
      );

      // 6. Restore original panel disables proxy overlay immediately while keeping index.html pristine
      const restored = await restoreOriginalNeroNetPanel({
        mode: "win-local",
        pluginDataDir: dir,
        neronetWinDir,
      });
      assert.equal(restored.ok, true);
      assert.equal(restored.restored, true);
      assert.equal(readFileSync(join(neronetWinDir, "webui", "index.html"), "utf8"), origIndexHtml);
      const restoredHtml = await (await fetch(`${localUrl}/`)).text();
      assert.equal(restoredHtml, origIndexHtml);
    } finally {
      await proxy.close();
      await new Promise<void>((resolveClose) => mockUpstream.close(() => resolveClose()));
    }
    assert.equal(existsSync(join(neronetWinDir, "webui", "prismux-panel-overlay.js")), false);
    assert.equal(existsSync(join(neronetWinDir, "webui", "prismux-panel-overlay.css")), false);
    assert.equal(existsSync(join(neronetWinDir, "webui", "prismux-pack-state.json")), false);
    assert.equal(buildNeroNetPackSnapshot(dir).overlayInjected, false);
  });

  test("cleanupLegacyNeroNetResources prunes STOP-completed-*, excess/old supervisor logs & stale archives while physically protecting login bindings and configs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pmx-nn-clean-"));
    tempDirs.push(dir);
    const runtimeDataDir = join(dir, "runtime-data");
    const manager = new NeroNetRuntimeManager(runtimeDataDir, new QqLogRingBuffer(50));
    const neronetWinDir = manager.getPlatformDir("win-x64");
    const dataDir = join(neronetWinDir, "data");
    const cfgDir = join(dataDir, "config");
    mkdirSync(cfgDir, { recursive: true });
    mkdirSync(join(neronetWinDir, "app"), { recursive: true });
    mkdirSync(join(neronetWinDir, "scripts"), { recursive: true });
    writeFileSync(join(neronetWinDir, "app", "index.mjs"), "// stub", "utf8");
    writeFileSync(join(neronetWinDir, "scripts", "Start-NeroNet.ps1"), "# stub", "utf8");

    // Protected files that MUST NEVER be deleted
    const protectedFiles = [
      join(dataDir, "account-binding.json"),
      join(dataDir, "webui-initial-password.txt"),
      join(cfgDir, "onebot_123456.json"),
      join(cfgDir, "runtime.json"),
      join(cfgDir, "neronet-actions.json"),
    ];
    for (const file of protectedFiles) {
      writeFileSync(file, '{"protected":true}\n', "utf8");
    }

    // Legacy clutter to be cleaned
    const stopMarker1 = join(dataDir, "STOP-completed-1796141673-2984");
    const stopMarker2 = join(dataDir, "STOP-completed-1796141760-3417");
    writeFileSync(stopMarker1, "stop1", "utf8");
    writeFileSync(stopMarker2, "stop2", "utf8");

    const nowMs = Date.now();
    // Create 13 supervisor logs: newest 10 within 7d should be kept, 3 excess/old removed
    for (let i = 0; i < 13; i += 1) {
      const logPath = join(dataDir, `supervisor-20261205-${String(i).padStart(6, "0")}.out.log`);
      writeFileSync(logPath, `log-${i}`, "utf8");
      const ageMs = i < 10 ? i * 60_000 : 10 * 24 * 60 * 60 * 1000 + i * 60_000;
      const t = new Date(nowMs - ageMs);
      utimesSync(logPath, t, t);
    }

    // Stale runtime version dir & old archive
    const oldVerDir = join(manager.getRuntimeRoot(), "win-x64-1.9.0");
    mkdirSync(oldVerDir, { recursive: true });
    const downloadsDir = join(manager.getRuntimeRoot(), "downloads");
    mkdirSync(downloadsDir, { recursive: true });
    const oldArchive = join(downloadsDir, "NeroNet-1.9.0-win-x64-with-node.zip");
    writeFileSync(oldArchive, "old-zip-bytes", "utf8");
    const stalePackDir = join(dataDir, "prismux-plugins-legacy-0.1");
    mkdirSync(stalePackDir, { recursive: true });

    const res = await cleanupLegacyNeroNetResources({
      mode: "win-local",
      pluginDataDir: dir,
      runtimeDataDir,
      neronetWinDir,
      neronetManager: manager,
      nowMs,
    });

    assert.equal(res.ok, true);
    assert.ok(res.removedCount >= 8, `Expected >= 8 removed items, got ${res.removedCount}`);
    assert.equal(existsSync(stopMarker1), false);
    assert.equal(existsSync(stopMarker2), false);
    assert.equal(existsSync(oldVerDir), false);
    assert.equal(existsSync(oldArchive), false);
    assert.equal(existsSync(stalePackDir), false);

    // Newest 10 logs retained, oldest 3 pruned
    assert.equal(existsSync(join(dataDir, "supervisor-20261205-000000.out.log")), true);
    assert.equal(existsSync(join(dataDir, "supervisor-20261205-000009.out.log")), true);
    assert.equal(existsSync(join(dataDir, "supervisor-20261205-000010.out.log")), false);
    assert.equal(existsSync(join(dataDir, "supervisor-20261205-000012.out.log")), false);

    // Every single protected file MUST remain untouched
    for (const file of protectedFiles) {
      assert.equal(existsSync(file), true, `Protected file must NEVER be deleted: ${file}`);
    }
  });

  test("NeroNetRuntimeManager resolves Tier-1 local offline pre-assembled bundle with SHA-256 verification and zero network calls", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pmx-nn-offline-"));
    tempDirs.push(dir);
    const bundleDir = join(dir, "offline-bundles");
    mkdirSync(bundleDir, { recursive: true });

    const fileName = `NeroNet-${NERONET_VERSION}-linux-x64.tar.gz`;
    const payload = Buffer.from(
      "prismux-preassembled-neronet-offline-bundle-payload".repeat(32),
      "utf8",
    );
    const validSha = createHash("sha256").update(payload).digest("hex");
    writeFileSync(join(bundleDir, fileName), payload);

    const manager = new NeroNetRuntimeManager(join(dir, "runtime-data"), new QqLogRingBuffer(50));

    // 1. Tampered SHA256SUMS.txt must be rejected even for local bundle
    writeFileSync(join(bundleDir, "SHA256SUMS.txt"), `${"f".repeat(64)}  ${fileName}\n`, "utf8");
    await assert.rejects(
      () =>
        manager.installPlatformRuntime("linux-x64", {
          skipExtract: true,
          localBundleDirs: [bundleDir],
          assetOverride: {
            downloadUrl: "http://127.0.0.1:1/unreachable",
            checksumsUrl: "http://127.0.0.1:1/unreachable",
          },
        }),
      /SHA-256 校验失败/,
    );

    // 2. Valid local SHA256SUMS.txt succeeds completely offline without touching unreachable URLs
    writeFileSync(join(bundleDir, "SHA256SUMS.txt"), `${validSha}  ${fileName}\n`, "utf8");
    const installed = await manager.installPlatformRuntime("linux-x64", {
      skipExtract: true,
      localBundleDirs: [bundleDir],
      assetOverride: {
        downloadUrl: "http://127.0.0.1:1/unreachable",
        checksumsUrl: "http://127.0.0.1:1/unreachable",
      },
    });
    assert.equal(installed.source, "local-bundle");
    assert.equal(installed.sha256, validSha);
    assert.equal(manager.isLinuxTarballCached(), true);
  });
});
