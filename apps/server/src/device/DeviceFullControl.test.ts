// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  DeviceHostId,
  DeviceId,
  type DeviceSummary,
  LOCAL_DEVICE_HOST_ID,
  ThreadId,
} from "@prismux/core-contracts";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "@effect/vitest";

import { AGENT_DEVICE_IME_HELPER } from "./DeviceActions.ts";
import { appendDeviceAuditLog, deviceAuditLogPath } from "./DeviceAuditLog.ts";
import {
  assertPrivilegedControlAllowed,
  executeDeviceApp,
  executeDeviceFile,
  executeDeviceShell,
  executeDeviceSystem,
} from "./DeviceFullControl.ts";
import type { DeviceHostReady } from "./DeviceHost.ts";

const localAndroid: DeviceSummary = {
  hostId: LOCAL_DEVICE_HOST_ID,
  id: DeviceId.make("emulator-5554"),
  platform: "android",
  name: "prismux_pixel",
  version: "Android 15",
  booted: true,
  physical: false,
  isDefault: true,
  supportsRoot: true,
  hasPlayStore: false,
};

const remoteAndroid: DeviceSummary = {
  ...localAndroid,
  hostId: DeviceHostId.make("ssh-mac-mini"),
};

function makeReady(
  handler: (
    command: string,
    args: ReadonlyArray<string>,
  ) => { readonly code: number; readonly stdout: string; readonly stderr: string },
): DeviceHostReady {
  const unused = Effect.die("unused");
  return {
    nodePath: process.execPath,
    hub: { origin: "http://127.0.0.1:0" },
    devices: {
      list: unused,
      boot: () => unused,
      attach: () => unused,
      shutdown: () => unused,
      screenshot: () => unused,
    },
    helpers: { serveSimAxSettings: null, serveSimCli: null },
    run: (command, args) => Effect.sync(() => handler(command, args)),
  };
}

describe("DeviceFullControl", () => {
  it.live("仅向安装进程传递完整的临时包，成功后清理并隐藏下载凭据", () =>
    Effect.gen(function* () {
      const server = yield* Effect.acquireDisposable(
        Effect.sync(() =>
          NodeHttp.createServer((request, response) => {
            if (request.url === "/missing") {
              response.writeHead(404);
              response.end();
              return;
            }
            response.writeHead(200, { "Content-Type": "application/octet-stream" });
            response.write(Buffer.alloc(70_000, 7));
            response.end(Buffer.from([11, 19]));
          }),
        ),
      );
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve, reject) =>
            server.once("error", reject).listen(0, "127.0.0.1", resolve),
          ),
      );
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("本机测试服务未启动");
      const origin = "http://127.0.0.1:" + address.port;
      const calls: string[] = [];
      const ready: DeviceHostReady = {
        ...makeReady(() => {
          throw new Error("意外的设备调用");
        }),
        run: (_command, args) =>
          Effect.promise(async () => {
            const file = args.at(-1)!;
            calls.push(file);
            const bytes = await NodeFSP.readFile(file);
            expect(bytes.byteLength).toBe(70_002);
            expect(Array.from(bytes.subarray(-2))).toEqual([11, 19]);
            return { code: 0, stdout: "Ok", stderr: "" };
          }),
      };
      const install = (suffix: string) =>
        executeDeviceApp({
          ready,
          device: localAndroid,
          params: { action: "install", apkPathOrUrl: origin + suffix },
          allowRemotePrivileged: false,
        });
      const installed = yield* install("/app.apk?signature=private-demo");
      expect(installed.ok).toBe(true);
      expect(calls).toHaveLength(1);
      yield* Effect.promise(async () => {
        await expect(NodeFSP.stat(NodePath.dirname(calls[0]!))).rejects.toMatchObject({
          code: "ENOENT",
        });
      });
      expect(installed.summary).not.toContain("private-demo");
      const failed = yield* Effect.flip(install("/missing"));
      expect(failed._tag).toBe("DeviceOperationError");
      expect(calls).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("allows local root execution by default and blocks remote hosts without opt-in", () =>
    Effect.gen(function* () {
      yield* assertPrivilegedControlAllowed({
        hostId: LOCAL_DEVICE_HOST_ID,
        allowRemotePrivileged: false,
        operation: "device_shell",
      });

      const blocked = yield* assertPrivilegedControlAllowed({
        hostId: remoteAndroid.hostId,
        allowRemotePrivileged: false,
        operation: "device_shell",
      }).pipe(Effect.flip);
      expect(blocked._tag).toBe("DeviceToolUnavailableError");
      expect(blocked.reason).toContain("disabled by default");

      yield* assertPrivilegedControlAllowed({
        hostId: remoteAndroid.hostId,
        allowRemotePrivileged: true,
        operation: "device_shell",
      });
    }),
  );

  it.effect("runs local Android shell commands as uid 0 via adb root", () =>
    Effect.gen(function* () {
      const calls: Array<string> = [];
      let rooted = false;
      const ready = makeReady((command, args) => {
        const line = `${command} ${args.join(" ")}`;
        calls.push(line);
        if (args.includes("root")) {
          rooted = true;
          return { code: 0, stdout: "restarting adbd as root\n", stderr: "" };
        }
        if (args.includes("wait-for-device")) {
          return { code: 0, stdout: "", stderr: "" };
        }
        if (args.at(-2) === "id" && args.at(-1) === "-u") {
          return { code: 0, stdout: rooted ? "0\n" : "2000\n", stderr: "" };
        }
        if (args.at(-1) === "id") {
          return { code: 0, stdout: "uid=0(root) gid=0(root)\n", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      });

      const res = yield* executeDeviceShell({
        ready,
        device: localAndroid,
        params: { command: "id" },
        allowRemotePrivileged: false,
      });
      expect(res.ok).toBe(true);
      expect(res.usedRoot).toBe(true);
      expect(res.uid).toBe(0);
      expect(res.stdout).toContain("uid=0(root)");
      expect(calls.some((line) => line.includes("adb -s emulator-5554 root"))).toBe(true);
    }),
  );

  it.effect("manages apps, protected /data/data files, and system settings cleanly", () =>
    Effect.gen(function* () {
      const commands: Array<string> = [];
      const ready = makeReady((command, args) => {
        commands.push(`${command} ${args.join(" ")}`);
        if (args.includes("id") && args.includes("-u")) {
          return { code: 0, stdout: "0\n", stderr: "" };
        }
        if (args.includes("packages")) {
          return {
            code: 0,
            stdout: "package:com.example.demo\npackage:com.android.settings\n",
            stderr: "",
          };
        }
        if (args.includes("settings") && args.includes("get")) {
          return { code: 0, stdout: "10.0.2.2:7890\n", stderr: "" };
        }
        return { code: 0, stdout: "total 4\ndrwxrwx--x shared_prefs\n", stderr: "" };
      });

      const listed = yield* executeDeviceApp({
        ready,
        device: localAndroid,
        params: { action: "list", thirdPartyOnly: true },
        allowRemotePrivileged: false,
      });
      expect(listed.ok).toBe(true);
      expect(listed.packages).toEqual(["com.android.settings", "com.example.demo"]);

      const dataDir = yield* executeDeviceApp({
        ready,
        device: localAndroid,
        params: { action: "list_data", appId: "com.example.demo" },
        allowRemotePrivileged: false,
      });
      expect(dataDir.ok).toBe(true);
      expect(dataDir.entries?.some((line) => line.includes("shared_prefs"))).toBe(true);

      const pulled = yield* executeDeviceFile({
        ready,
        device: localAndroid,
        params: {
          action: "pull",
          devicePath: "/data/data/com.example.demo/shared_prefs/app.xml",
          localPath: "/tmp/app.xml",
        },
        allowRemotePrivileged: false,
      });
      expect(pulled.ok).toBe(true);
      expect(pulled.summary).toContain("(root)");
      expect(
        commands.some((line) => line.includes("adb -s emulator-5554 pull /data/local/tmp/")),
      ).toBe(true);

      const got = yield* executeDeviceSystem({
        ready,
        device: localAndroid,
        params: { action: "settings_get", namespace: "global", key: "http_proxy" },
        allowRemotePrivileged: false,
      });
      expect(got.ok).toBe(true);
      expect(got.value).toBe("10.0.2.2:7890");
    }),
  );

  it.effect(
    "Issue #105: device_system input_text 在 Gboard 中文输入法下注入 ASCII URL 不经 adb input text 且恢复原输入法",
    () =>
      Effect.gen(function* () {
        const gboard =
          "com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME";
        const url = "https://lite.duckduckgo.com/lite/";
        const calls: Array<ReadonlyArray<string>> = [];
        const ready = makeReady((_command, args) => {
          calls.push(args);
          const joined = args.join(" ");
          if (joined.endsWith("default_input_method"))
            return { code: 0, stdout: `${gboard}\n`, stderr: "" };
          if (joined.endsWith("dumpsys input_method")) {
            return {
              code: 0,
              stdout: `mCurMethodId=${AGENT_DEVICE_IME_HELPER}\nmBoundToMethod=true\nmInputStarted=true\n`,
              stderr: "",
            };
          }
          return { code: 0, stdout: "", stderr: "" };
        });

        const result = yield* executeDeviceSystem({
          ready,
          device: localAndroid,
          params: { action: "input_text", text: url },
          allowRemotePrivileged: false,
        });
        expect(result.ok).toBe(true);
        expect(result.summary).toBe("Injected text without hijacking IME");
        expect(calls.some((args) => args.slice(3, 5).join(" ") === "input text")).toBe(false);
        const broadcast = calls.find((args) =>
          args.some((arg) => arg.includes("ACTION_INPUT_TEXT_B64")),
        );
        expect(broadcast?.at(-1)).toBe(Buffer.from(url, "utf8").toString("base64"));
        expect(calls.at(-1)?.slice(3)).toEqual(["ime", "set", gboard]);
      }),
  );

  it.effect("appends structured audit entries to <stateDir>/device/audit.jsonl", () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "prismux-audit-test-")),
      );
      try {
        yield* Effect.promise(() =>
          appendDeviceAuditLog(tmp, {
            timestamp: "2026-12-18T00:00:00.000Z",
            threadId: ThreadId.make("thread-1"),
            hostId: LOCAL_DEVICE_HOST_ID,
            deviceId: localAndroid.id,
            tool: "device_shell",
            action: "exec",
            ok: true,
            root: true,
            durationMs: 23,
            summary: "id",
          }),
        );
        const content = yield* Effect.promise(() =>
          NodeFSP.readFile(deviceAuditLogPath(tmp), "utf8"),
        );
        const parsed = JSON.parse(content.trim()) as {
          tool: string;
          root: boolean;
          durationMs: number;
        };
        expect(parsed).toMatchObject({ tool: "device_shell", root: true, durationMs: 23 });
      } finally {
        yield* Effect.promise(() =>
          NodeFSP.rm(tmp, { recursive: true, force: true }).catch(() => undefined),
        );
      }
    }),
  );
});
