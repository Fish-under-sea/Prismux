import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { ServiceDiagnosticsService } from "./ServiceDiagnosticsService.js";

describe("ServiceDiagnosticsService mobile emulator alignment", () => {
  it("detects device toolchain binaries installed under <dataDir>/tools/<pkg>/<version> and reports partial Android SDK as degraded", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "prismux-diag-device-"));
    const sdkDir = join(tempDir, "android-sdk");
    const isWin = process.platform === "win32";
    try {
      // Simulate real DeviceToolchain layout: <dataDir>/tools/expo-device-hub/0.2.2/node_modules/expo-device-hub/package.json
      const hubPkgDir = join(
        tempDir,
        "tools",
        "expo-device-hub",
        "0.2.2",
        "node_modules",
        "expo-device-hub",
      );
      await mkdir(hubPkgDir, { recursive: true });
      await writeFile(join(hubPkgDir, "package.json"), '{"name":"expo-device-hub"}\n', "utf8");

      const adbPath = join(sdkDir, "platform-tools", isWin ? "adb.exe" : "adb");
      await mkdir(join(sdkDir, "platform-tools"), { recursive: true });
      await writeFile(adbPath, "stub", "utf8");

      const service = new ServiceDiagnosticsService({
        dataDir: tempDir,
        version: "1.0.3-beta.1",
        headless: true,
        startedAt: Date.now(),
        detectAndroidSdk: () => ({ sdkRoot: sdkDir, adbPath }),
        cliProbe: async () => ({ found: false, path: null, version: null, latencyMs: 1 }),
        networkProbe: async () => ({ reachable: true, statusCode: 200, latencyMs: 10 }),
      });

      const report = await service.runDiagnostics({ force: true });
      const hubItem = report.items.find((item) => item.id === "tool.expo_device_hub");
      expect(hubItem?.status).toBe("ok");
      expect(hubItem?.settingsRoute).toBe("/settings/devices");

      const sdkItem = report.items.find((item) => item.id === "tool.android_sdk");
      expect(sdkItem?.status).toBe("degraded");
      expect(sdkItem?.summary).toContain("缺少");
      expect(sdkItem?.settingsRoute).toBe("/settings/devices");

      const ffmpegItem = report.items.find((item) => item.id === "tool.ffmpeg");
      expect(ffmpegItem).toBeDefined();
      expect(ffmpegItem?.settingsRoute).toBe("/settings/devices");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
