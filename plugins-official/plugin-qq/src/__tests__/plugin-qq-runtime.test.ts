import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import {
  buildWinIsolatedSandboxSpec,
  buildWinLocalLaunchSpec,
  buildWslLaunchSpec,
  buildWslProvisionScript,
  decodeWslOutput,
  manifest,
  NERONET_ATTRIBUTION,
  NeroNetRuntimeManager,
  parseRainbowConfigJson,
  parseSha256Sums,
  parseWslListVerbose,
  PLUGIN_QQ_USER_AGENT,
  PLUGIN_QQ_VERSION,
  pruneStaleWindowsInstallers,
  QqLogRingBuffer,
  QqRuntimeController,
  redactSensitiveLogText,
  toWslMountPath
} from "../index.js";

describe("@prismux/plugin-qq tri-mode runtime & NeroNet compliance", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("declares settings-sidebar-footer QQBOT entry with Prismux app icon", () => {
    assert.equal(manifest.id, "qq");
    assert.equal(manifest.modelVisible, false);
    assert.deepEqual(manifest.settingsEntry, {
      slot: "settings-sidebar-footer",
      title: "QQBOT",
      subtitle: "三模式 OneBot v11 秘书与群聊桥接",
      icon: "prismux-app",
      routeSlug: "qq",
      statusRoute: "/v1/plugins/runtime/qq/status"
    });
  });

  test("builds accurate Mode 1 (win-local), Mode 2 (win-isolated sandbox), and Mode 3 (wsl-linux) launch specs", () => {
    const mode1 = buildWinLocalLaunchSpec({
      neronetWinDir: "C:\\Users\\Test\\.prismux\\plugins\\qq\\runtimes\\neronet\\win-x64-2.1.1",
      nodeExecutable: "C:\\Program Files\\nodejs\\node.exe",
      botPid: 4321,
      adminPid: 1234
    });
    assert.equal(mode1.executable, "powershell.exe");
    assert.ok(mode1.args.includes("-BotPid"));
    assert.ok(mode1.args.includes("4321"));
    assert.ok(mode1.args.includes("-AdminPid"));
    assert.ok(mode1.args.includes("1234"));

    const sandbox = buildWinIsolatedSandboxSpec({
      pluginRuntimeDataDir: "C:\\Users\\Test\\.prismux\\plugins\\qq\\runtime-data",
      qqExecutable: "C:\\Program Files\\Tencent\\QQNT\\QQ.exe",
      excludedPersonalPids: [1111, 2222, 1111],
      baseEnv: { PATH: "C:\\Windows\\System32", USERPROFILE: "C:\\Users\\RealUser" }
    });
    assert.deepEqual(sandbox.excludedPersonalPids, [1111, 2222]);
    assert.notEqual(sandbox.env["USERPROFILE"], "C:\\Users\\RealUser");
    assert.equal(sandbox.env["USERPROFILE"], sandbox.userProfileDir);
    assert.equal(sandbox.env["APPDATA"], sandbox.appDataDir);
    assert.equal(sandbox.env["LOCALAPPDATA"], sandbox.localAppDataDir);
    assert.equal(sandbox.env["PRISMUX_QQ_ISOLATED"], "1");
    assert.equal(sandbox.wsPort, 3011);

    const wslSpec = buildWslLaunchSpec({
      distro: "Ubuntu-24.04",
      display: ":99",
      statusPort: 5120,
      wsPort: 3021,
      httpPort: 3020
    });
    assert.equal(wslSpec.distro, "Ubuntu-24.04");
    assert.match(wslSpec.script, /Xvfb :99/);
    assert.match(wslSpec.script, /NERONET_ONEBOT_WS_PORT=3021/);
    assert.equal(toWslMountPath("D:\\Fish-code\\test.tar.gz"), "/mnt/d/Fish-code/test.tar.gz");
  });

  test("decodes UTF-16LE wsl -l -v output and filters out Docker helper distros", () => {
    const rawText = [
      "  NAME                   STATE           VERSION",
      "* Ubuntu-24.04           Running         2",
      "  docker-desktop         Running         2",
      "  docker-desktop-data    Stopped         2",
      "  Debian                 Stopped         2"
    ].join("\r\n");
    const utf16Buf = Buffer.from(`\uFEFF${rawText}`, "utf16le");
    const decoded = decodeWslOutput(utf16Buf);
    const distros = parseWslListVerbose(decoded);
    assert.equal(distros.length, 2);
    assert.deepEqual(distros[0], {
      name: "Ubuntu-24.04",
      state: "Running",
      version: 2,
      isDefault: true
    });
    assert.deepEqual(distros[1], {
      name: "Debian",
      state: "Stopped",
      version: 2,
      isDefault: false
    });
  });

  test("redacts tokens and secrets in log ring buffer and enforces PolyForm license gate before runtime install", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pmx-qq-rt-"));
    tempDirs.push(dir);

    const logs = new QqLogRingBuffer(50);
    const entry = logs.push(
      "info",
      "onebot",
      'Connecting with Authorization: Bearer super_secret_token_999 and access_token="abc123456"'
    );
    assert.ok(!entry.message.includes("super_secret_token_999"));
    assert.ok(!entry.message.includes("abc123456"));
    assert.match(redactSensitiveLogText("password=mysecret"), /\[REDACTED\]/);

    const controller = new QqRuntimeController({ pluginDataDir: dir });
    try {
      assert.equal(controller.getSnapshot().attribution.projectName, NERONET_ATTRIBUTION.projectName);
      assert.equal(controller.getSnapshot().settings.licenseAccepted, false);
      await assert.rejects(
        () => controller.startMode("win-local"),
        /PolyForm Noncommercial License 1\.0\.0/
      );
      controller.acceptLicense(true);
      assert.equal(controller.getSnapshot().settings.licenseAccepted, true);
    } finally {
      await controller.dispose();
    }
  });

  test("verifies SHA256SUMS.txt integrity and blocks tampered NeroNet archives", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pmx-qq-sha-"));
    tempDirs.push(dir);

    const payload = Buffer.from("mock-neronet-linux-archive-content-0123456789".repeat(40), "utf8");
    const validSha = createHash("sha256").update(payload).digest("hex");
    const badSha = "0".repeat(64);
    let serveTampered = false;

    const server = http.createServer((req, res) => {
      if (req.url === "/SHA256SUMS.txt") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(`${serveTampered ? badSha : validSha}  NeroNet-2.1.1-linux-x64.tar.gz\n`);
        return;
      }
      if (req.url === "/NeroNet-2.1.1-linux-x64.tar.gz") {
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": String(payload.byteLength)
        });
        res.end(payload);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const sums = parseSha256Sums(`${validSha} *NeroNet-2.1.1-linux-x64.tar.gz\n`);
      assert.equal(sums.get("NeroNet-2.1.1-linux-x64.tar.gz"), validSha);

      const manager = new NeroNetRuntimeManager(dir, new QqLogRingBuffer(50));

      // 1. Tampered digest must be rejected cleanly
      serveTampered = true;
      await assert.rejects(
        () =>
          manager.installPlatformRuntime("linux-x64", {
            skipExtract: true,
            assetOverride: {
              downloadUrl: `${baseUrl}/NeroNet-2.1.1-linux-x64.tar.gz`,
              checksumsUrl: `${baseUrl}/SHA256SUMS.txt`
            }
          }),
        /SHA-256 校验失败/
      );
      assert.equal(manager.isLinuxTarballCached(), false);

      // 2. Valid digest passes and caches archive; cleanupConsumedArchive removes archive & empty downloads dir
      serveTampered = false;
      const installed = await manager.installPlatformRuntime("linux-x64", {
        skipExtract: true,
        assetOverride: {
          downloadUrl: `${baseUrl}/NeroNet-2.1.1-linux-x64.tar.gz`,
          checksumsUrl: `${baseUrl}/SHA256SUMS.txt`
        }
      });
      assert.equal(installed.sha256, validSha);
      assert.equal(manager.isLinuxTarballCached(), true);
      manager.cleanupConsumedArchive(installed.archivePath);
      assert.equal(manager.isLinuxTarballCached(), false);
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  test("parses upstream QQ rainbow metadata and generates idempotent WSL provisioning script", () => {
    const parsed = parseRainbowConfigJson(
      'var params = {"ntVersion":"9.9.17","ntDownloadX64Url":"https://dldir1.qq.com/qqfile/qq/QQNT/Windows/QQ.exe"};'
    );
    assert.equal(parsed?.["ntVersion"], "9.9.17");
    assert.equal(
      parsed?.["ntDownloadX64Url"],
      "https://dldir1.qq.com/qqfile/qq/QQNT/Windows/QQ.exe"
    );

    const script = buildWslProvisionScript({
      wslNeroNetTarballPath: "/mnt/c/Users/Test/neronet.tar.gz",
      linuxQqDebUrl: "https://dldir1.qq.com/qqfile/qq/QQNT/Linux/QQ.deb",
      installXvfb: true,
      installLinuxQq: true,
      installNeroNet: true
    });
    assert.match(script, /set -eu/);
    assert.match(script, /Refusing unsafe HOME directory/);
    assert.match(script, /Refusing symlink WORKDIR/);
    assert.match(script, /xvfb imagemagick/);
    assert.match(script, /linuxqq\.deb/);
    assert.match(script, /tar -xzf '\/mnt\/c\/Users\/Test\/neronet\.tar\.gz'/);
    assert.ok(
      script.indexOf("tar -xzf '/mnt/c/Users/Test/neronet.tar.gz'") <
        script.indexOf("apt-get update"),
      "user-space NeroNet extraction must run before privileged apt-get"
    );
  });

  test("deletion guards refuse out-of-bounds paths and preserve non-installer user files", () => {
    const outerDir = mkdtempSync(join(tmpdir(), "pmx-qq-del-guard-"));
    tempDirs.push(outerDir);
    const runtimeDataDir = join(outerDir, "runtime-data");
    const outsideVictim = join(outerDir, "NeroNet-2.1.1-win-x64.zip");
    writeFileSync(outsideVictim, "precious-outside-data", "utf8");

    const manager = new NeroNetRuntimeManager(runtimeDataDir, new QqLogRingBuffer(50));
    const neronetDownloads = join(manager.getRuntimeRoot(), "downloads");
    mkdirSync(neronetDownloads, { recursive: true });
    const unrelatedInside = join(neronetDownloads, "user-notes.txt");
    const realArchive = join(neronetDownloads, "NeroNet-2.1.1-win-x64.zip");
    writeFileSync(unrelatedInside, "keep-me", "utf8");
    writeFileSync(realArchive, "archive-data", "utf8");

    // 1. Out-of-bounds path must NEVER be deleted
    manager.cleanupConsumedArchive(outsideVictim);
    assert.equal(existsSync(outsideVictim), true);

    // 2. Non-NeroNet filename inside downloads must NEVER be deleted
    manager.cleanupConsumedArchive(unrelatedInside);
    assert.equal(existsSync(unrelatedInside), true);

    // 3. Valid NeroNet archive inside downloads IS deleted, while non-empty downloads dir is kept
    manager.cleanupConsumedArchive(realArchive);
    assert.equal(existsSync(realArchive), false);
    assert.equal(existsSync(unrelatedInside), true);

    // 4. Stale runtime pruner deletes only old semver/staging dirs and keeps arbitrary user folders
    const oldVerDir = join(manager.getRuntimeRoot(), "win-x64-1.0.0");
    const stagingDir = join(manager.getRuntimeRoot(), "win-x64-2.1.1.staging-12345");
    const userFolder = join(manager.getRuntimeRoot(), "my-custom-backup");
    mkdirSync(oldVerDir, { recursive: true });
    mkdirSync(stagingDir, { recursive: true });
    mkdirSync(userFolder, { recursive: true });
    manager.pruneStaleRuntimeArtifacts("win-x64");
    assert.equal(existsSync(oldVerDir), false);
    assert.equal(existsSync(stagingDir), false);
    assert.equal(existsSync(userFolder), true);

    // 5. Windows installer pruner deletes only QQNT-Setup-*.exe(.part)? and preserves user files
    const installersDir = join(runtimeDataDir, "tmp", "installers");
    mkdirSync(installersDir, { recursive: true });
    const staleInstaller = join(installersDir, "QQNT-Setup-9.9.17-x64.exe");
    const stalePart = join(installersDir, "QQNT-Setup-9.9.17-x64.exe.part");
    const userFile = join(installersDir, "readme-keep.txt");
    writeFileSync(staleInstaller, "exe", "utf8");
    writeFileSync(stalePart, "part", "utf8");
    writeFileSync(userFile, "keep", "utf8");
    pruneStaleWindowsInstallers(runtimeDataDir);
    assert.equal(existsSync(staleInstaller), false);
    assert.equal(existsSync(stalePart), false);
    assert.equal(existsSync(userFile), true);
  });

  test("dynamic User-Agent matches bundled manifest version and settings persist atomically with corrupt backup", () => {
    assert.equal(PLUGIN_QQ_VERSION, manifest.version);
    assert.equal(PLUGIN_QQ_USER_AGENT, `Prismux-Plugin-QQ/${manifest.version}`);

    const dir = mkdtempSync(join(tmpdir(), "pmx-qq-atomic-"));
    tempDirs.push(dir);
    const runtimeDir = join(dir, "runtime-data");
    mkdirSync(runtimeDir, { recursive: true });
    const settingsPath = join(runtimeDir, "mode-settings.json");
    writeFileSync(settingsPath, "{truncated-corrupt-json", "utf8");

    const controller = new QqRuntimeController({ pluginDataDir: dir });
    try {
      // Malformed JSON must leave a `.corrupt.*` backup instead of silently erasing user evidence
      const backups = readdirSync(runtimeDir).filter((f) =>
        f.startsWith("mode-settings.json.corrupt.")
      );
      assert.ok(backups.length >= 1, "corrupt mode-settings.json should be backed up");
      assert.equal(readFileSync(join(runtimeDir, backups[0]!), "utf8"), "{truncated-corrupt-json");

      // Saving valid settings uses atomic temp+rename leaving zero leftover `.tmp-*` files
      controller.updateSettings({ activeMode: "win-isolated", winIsolatedWsPort: 3099 });
      const tmpLeftovers = readdirSync(runtimeDir).filter((f) => f.startsWith(".tmp-"));
      assert.equal(tmpLeftovers.length, 0);
      const saved = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
      assert.equal(saved["activeMode"], "win-isolated");
      assert.equal(saved["winIsolatedWsPort"], 3099);

      // Re-loading ignores invalid field types and preserves valid fields
      writeFileSync(
        settingsPath,
        JSON.stringify({
          activeMode: "wsl-linux",
          winLocalWsPort: "invalid-port",
          wslWsPort: 3121,
          unknownInjectedField: "should-be-dropped"
        }),
        "utf8"
      );
      const controller2 = new QqRuntimeController({ pluginDataDir: dir });
      try {
        const snap = controller2.getSnapshot();
        assert.equal(snap.settings.activeMode, "wsl-linux");
        assert.equal(snap.settings.winLocalWsPort, 3001);
        assert.equal(snap.settings.wslWsPort, 3121);
        assert.equal(
          (snap.settings as unknown as Record<string, unknown>)["unknownInjectedField"],
          undefined
        );
      } finally {
        controller2.dispose();
      }
    } finally {
      controller.dispose();
    }
  });
});
