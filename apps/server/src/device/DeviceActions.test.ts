// @effect-diagnostics nodeBuiltinImport:off
import * as NodeHttp2 from "node:http2";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  DeviceControlInterruptedError,
  LOCAL_DEVICE_HOST_ID,
  type DeviceActionInput,
  type DevicePlatform,
} from "@prismux/core-contracts";
import * as HostProcess from "@prismux/core-shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { decodeEmulatorClipData } from "./AndroidClipboard.ts";
import {
  AGENT_DEVICE_IME_HELPER,
  normalizeDeviceLocale,
  parseAndroidActiveLocale,
  parseAndroidImeHelperBinding,
  parseAndroidNetworkDiagnostics,
  readDeviceDetail,
  runDeviceAction,
  splitTextForAndroidImeHelper,
} from "./DeviceActions.ts";
import type { DeviceHostReady } from "./DeviceHost.ts";

type Call = { command: string; args: ReadonlyArray<string>; stdin?: string };

const makeReady = (
  respond: (call: Call) => { stdout?: string; stderr?: string; code?: number } = () => ({}),
  helpers: DeviceHostReady["helpers"] = {
    serveSimAxSettings: "/hub/simax/serve-sim-ax-settings",
    serveSimCli: "/hub/serve-sim.js",
  },
) => {
  const calls: Call[] = [];
  const unused = Effect.die("Device actions run host commands, never device operations");
  const ready: DeviceHostReady = {
    nodePath: process.execPath,
    hub: { origin: "http://127.0.0.1:1" },
    devices: {
      list: unused,
      boot: () => unused,
      attach: () => unused,
      shutdown: () => unused,
      screenshot: () => unused,
    },
    helpers,
    run: (command, args, options) =>
      Effect.sync(() => {
        const call = { command, args, ...(options?.stdin ? { stdin: options.stdin } : {}) };
        calls.push(call);
        const result = respond(call);
        return {
          stdout: result.stdout ?? "",
          stderr: result.stderr ?? "",
          code: result.code ?? 0,
        };
      }),
  };
  return { ready, calls };
};

const udid = "SIM-1";

describe("runDeviceAction", () => {
  const deviceId = "emulator-5554";
  const userIme = "com.android.inputmethod.latin/.LatinIME";

  const guardedActions = [
    {
      name: "启用网络",
      input: { type: "setToggle", setting: "networkEnabled", value: true },
      steps: 3,
    },
    {
      name: "关闭网络",
      input: { type: "setToggle", setting: "networkEnabled", value: false },
      steps: 2,
    },
    {
      name: "减少动态效果",
      input: { type: "setToggle", setting: "reduceMotion", value: true },
      steps: 3,
    },
    {
      name: "调整方向和重力传感器",
      input: { type: "setOrientation", value: "portrait" },
      steps: 4,
    },
    {
      name: "批量授权",
      input: {
        type: "setPermission",
        permission: "contacts",
        decision: "grant",
        appId: "com.example.app",
      },
      steps: 2,
    },
    { name: "语言设置和广播", input: { type: "setLocale", locale: "zh" }, steps: 8 },
    { name: "iOS 语言设置", input: { type: "setLocale", locale: "zh" }, steps: 2, platform: "ios" },
    { name: "手动切换输入法", input: { type: "setIme", imeId: userIme }, steps: 2 },
    { name: "手动恢复输入法", input: { type: "restoreIme" }, steps: 5 },
    { name: "清除缓存定位", input: { type: "clearLocation" }, steps: 1 },
    { name: "ASCII 输入", input: { type: "inputText", text: "safe" }, steps: 4 },
    { name: "iOS 输入", input: { type: "inputText", text: "样本" }, steps: 1, platform: "ios" },
  ] as const;
  it.effect.each(
    guardedActions.flatMap((action) =>
      Array.from({ length: action.steps }, (_, completed) => ({ ...action, completed })),
    ),
  )("「$name」完成 $completed 步时接管，停止后续命令并保留中断原因", (scenario) =>
    Effect.gen(function* () {
      const platform: DevicePlatform = "platform" in scenario ? scenario.platform : "android";
      const input: DeviceActionInput = { deviceId, ...scenario.input };
      const { ready, calls } = makeReady(({ args }) => {
        if (args.at(-1) === "default_input_method") return { stdout: AGENT_DEVICE_IME_HELPER };
        if (args.at(-1) === "agent_device_ime_helper_previous_ime") return { stdout: userIme };
        if (args.at(-1) === "root") return { code: 1 };
        return {};
      });
      const interrupted = new DeviceControlInterruptedError({
        hostId: LOCAL_DEVICE_HOST_ID,
        deviceId,
        reason: "humanControl",
      });
      const check = Effect.suspend(() =>
        calls.length < scenario.completed ? Effect.void : Effect.fail(interrupted),
      );
      const result = yield* runDeviceAction(ready, platform, input, check).pipe(Effect.result);
      expect(calls).toHaveLength(scenario.completed);
      expect(result).toMatchObject({ _tag: "Failure", failure: interrupted });
    }),
  );

  it.effect.each(["ascii", "ime", "paste"] as const)("合法输入 %s 保持命令顺序和原文", (path) =>
    Effect.gen(function* () {
      const text = path === "ascii" ? "hello world" : "离线验收 🌊";
      const { ready, calls } = makeReady(({ args }) => {
        if (args.at(-1) === "default_input_method") return { stdout: userIme };
        if (path === "paste" && args[4] === "set" && args[5] === AGENT_DEVICE_IME_HELPER) {
          return { code: 1 };
        }
        return {};
      });
      yield* runDeviceAction(ready, "android", { type: "inputText", deviceId, text }, Effect.void);
      const steps = calls.map(({ args }) => args.slice(3));
      expect(steps.slice(0, 3)).toEqual([
        ["settings", "get", "secure", "default_input_method"],
        ["ime", "enable", AGENT_DEVICE_IME_HELPER],
        ["ime", "set", AGENT_DEVICE_IME_HELPER],
      ]);
      if (path === "ascii" || path === "ime") {
        expect(steps).toHaveLength(6);
        expect(steps[3]).toEqual(["dumpsys", "input_method"]);
        expect(steps[4]?.slice(0, 3)).toEqual(["am", "broadcast", "-p"]);
        expect(steps[4]?.at(-1)).toBe(Buffer.from(text, "utf8").toString("base64"));
      } else {
        expect(steps.slice(3, -1)).toEqual([
          ["cmd", "clipboard", "set", "text", `'${text}'`],
          ["input", "keyevent", "279"],
        ]);
      }
      expect(steps.at(-1)).toEqual(["ime", "set", userIme]);
    }),
  );

  it.effect.each(["ascii", "ime", "paste", "ios"] as const)(
    "输入 %s 失败时不回传宿主回显的正文或编码",
    (path) =>
      Effect.gen(function* () {
        const text = path === "ascii" ? "sample-secret" : "合成的隐私样本";
        const encoded = Buffer.from(text).toString("base64");
        const { ready } = makeReady(({ args }) => {
          if (args.at(-1) === "default_input_method") return { stdout: userIme };
          if (path === "paste" && args[4] === "set" && args[5] === AGENT_DEVICE_IME_HELPER) {
            return { code: 1 };
          }
          return args[3] === "ime" ? {} : { code: 7, stdout: encoded, stderr: text };
        });
        const error = yield* runDeviceAction(ready, path === "ios" ? "ios" : "android", {
          type: "inputText",
          deviceId,
          text,
        }).pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "DeviceOperationError", exitCode: 7 });
        expect(JSON.stringify(error)).not.toContain(text);
        expect(JSON.stringify(error)).not.toContain(encoded);
      }),
  );

  it.effect("切换前未取得原输入法时，接管后仍能从系统记录恢复且不发送文字", () =>
    Effect.gen(function* () {
      let switched = false;
      const { ready, calls } = makeReady(({ args }) => {
        if (args[4] === "set" && args[5] === AGENT_DEVICE_IME_HELPER) switched = true;
        if (switched && args.at(-1) === "default_input_method") {
          return { stdout: AGENT_DEVICE_IME_HELPER };
        }
        if (switched && args.at(-1) === "agent_device_ime_helper_previous_ime") {
          return { stdout: userIme };
        }
        return {};
      });
      const interrupted = new DeviceControlInterruptedError({
        hostId: LOCAL_DEVICE_HOST_ID,
        deviceId,
        reason: "humanControl",
      });
      const check = Effect.suspend(() => (switched ? Effect.fail(interrupted) : Effect.void));
      const error = yield* runDeviceAction(
        ready,
        "android",
        { type: "inputText", deviceId, text: "恢复验证" },
        check,
      ).pipe(Effect.flip);
      expect(error).toBe(interrupted);
      expect(calls.every(({ args }) => args[3] === "ime" || args[3] === "settings")).toBe(true);
      expect(calls.slice(-2).map(({ args }) => args.slice(3))).toEqual([
        ["ime", "enable", userIme],
        ["ime", "set", userIme],
      ]);
    }),
  );

  it.effect("广播已下发时取消任务，仍恢复原输入法一次且不改走粘贴", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const { ready, calls } = makeReady(({ args }) =>
        args.at(-1) === "default_input_method" ? { stdout: userIme } : {},
      );
      const run: DeviceHostReady["run"] = (command, args, options) =>
        ready
          .run(command, args, options)
          .pipe(
            Effect.tap(() =>
              args[4] === "broadcast"
                ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
                : Effect.void,
            ),
          );
      const action = yield* runDeviceAction(
        { ...ready, run },
        "android",
        { type: "inputText", deviceId, text: "取消验证" },
        Effect.void,
      ).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* Fiber.interrupt(action);
      expect(calls.map(({ args }) => args.slice(3, 5).join(" "))).toEqual([
        "settings get",
        "ime enable",
        "ime set",
        "dumpsys input_method",
        "am broadcast",
        "ime set",
      ]);
      expect(calls.at(-1)?.args.at(-1)).toBe(userIme);
    }),
  );

  it.live.each([
    "https://example.com/callback?code=1&state=2",
    "https://example.com/it's?a=1&b=2",
    "https://example.com/a b?key=value",
    "https://example.com/plain",
  ])("opens the complete Android URL %s", (url) =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const { ready, calls } = makeReady();
      yield* runDeviceAction(ready, "android", {
        type: "openUrl",
        deviceId: "emulator-5554",
        url,
      });
      const args = calls[0]!.args;
      expect(args.slice(0, 3)).toEqual(["-s", "emulator-5554", "shell"]);
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      // adb joins arguments verbatim before the Android shell parses them.
      const stdout = yield* spawner.string(
        ChildProcess.make("/bin/sh", [
          "-c",
          `am() { printf '%s\\0' "$@"; }\n${args.slice(3).join(" ")}`,
        ]),
      );
      expect(stdout.split("\0").slice(0, -1)).toEqual([
        "start",
        "-a",
        "android.intent.action.VIEW",
        "-d",
        url,
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    ["emulator-5554", "Physical size: 2560x1600", "portrait", "-9.81:0:0"],
    ["emulator-5554", "Physical size: 2560x1600", "landscape_left", "0:9.81:0"],
    ["R5CT1234", "Physical size: 2560x1600", "portrait", "3"],
    ["R5CT1234", "Physical size: 2560x1600", "landscape_left", "0"],
    ["R5CT1234", "Physical size: 1080x1920\nOverride size: 1920x1080", "portrait", "3"],
  ] as const)(
    "rotates from the natural orientation reported by wm size: %s %j %s",
    ([deviceId, wmSize, value, expected]) =>
      Effect.gen(function* () {
        const { ready, calls } = makeReady((call) =>
          call.args.join(" ").endsWith("shell wm size") ? { stdout: `${wmSize}\n` } : {},
        );
        yield* runDeviceAction(ready, "android", { type: "setOrientation", deviceId, value });
        expect(calls.at(-1)?.args.at(-1)).toBe(expected);
      }),
  );

  it.effect.each([
    ["camera", "grant", "android.permission.CAMERA"],
    ["photos", "revoke", "android.permission.READ_MEDIA_IMAGES"],
  ] as const)(
    "reports an Android %s %s that no pm command applied",
    ([permission, decision, firstPermission]) =>
      Effect.gen(function* () {
        const { ready } = makeReady((call) => ({
          code: 1,
          stderr: `Unknown package: ${call.args.at(-1)}`,
        }));
        const error = yield* Effect.flip(
          runDeviceAction(ready, "android", {
            type: "setPermission",
            deviceId: "emulator-5554",
            appId: "com.example.missing",
            permission,
            decision,
          }),
        );
        expect(error).toMatchObject({
          _tag: "DeviceOperationError",
          operation: "permission",
          cause: { stderr: `Unknown package: ${firstPermission}` },
        });
      }),
  );

  it.effect.each([
    [
      "photos",
      ["android.permission.READ_MEDIA_IMAGES", "android.permission.READ_EXTERNAL_STORAGE"],
      1,
    ],
    ["contacts", ["android.permission.READ_CONTACTS", "android.permission.WRITE_CONTACTS"], 0],
  ] as const)(
    "keeps a partially applied %s permission change",
    ([permission, permissions, success]) =>
      Effect.gen(function* () {
        const { ready, calls } = makeReady((call) => ({
          code: call.args.at(-1) === permissions[success] ? 0 : 1,
        }));
        const result = yield* runDeviceAction(ready, "android", {
          type: "setPermission",
          deviceId: "emulator-5554",
          appId: "com.example.app",
          permission,
          decision: "grant",
        });
        expect(result).toBeUndefined();
        expect(calls.map((call) => call.args.at(-1))).toEqual(permissions);
      }),
  );
});

describe("readDeviceDetail", () => {
  it.effect("仅查询前台应用时，Android 只读取一次窗口信息，iOS 不读取设置", () =>
    Effect.gen(function* () {
      const { ready, calls } = makeReady((call) =>
        call.args.join(" ").endsWith("shell dumpsys window")
          ? { stdout: "mCurrentFocus=Window{0d356b8 u0 com.example.todo/.MainActivity}" }
          : { code: 1 },
      );
      const app = yield* readDeviceDetail(ready, "android", "emulator-5554", "foregroundApp");
      expect(app.foregroundApp).toEqual({ id: "com.example.todo" });
      expect(calls.map((entry) => entry.args)).toEqual([
        ["-s", "emulator-5554", "shell", "dumpsys", "window"],
      ]);
      expect(yield* readDeviceDetail(ready, "ios", udid, "foregroundApp")).toEqual({
        settings: {},
        foregroundApp: null,
      });
      expect(calls).toHaveLength(1);
    }),
  );

  it.effect("reads the smallest iOS text size as small", () =>
    Effect.gen(function* () {
      const { ready } = makeReady((call) =>
        call.args.join(" ").endsWith("ui SIM-1 content_size")
          ? { stdout: "extra-small\n" }
          : { code: 1 },
      );
      const detail = yield* readDeviceDetail(ready, "ios", udid);
      expect(detail.settings.textSize).toBe("small");
    }),
  );

  it.effect("reads iOS settings from simctl and the accessibility helper", () =>
    Effect.gen(function* () {
      const { ready } = makeReady((call) => {
        const key = call.args.join(" ");
        if (key.endsWith("ui SIM-1 appearance")) return { stdout: "dark\n" };
        if (key.endsWith("ui SIM-1 content_size")) return { stdout: "extra-extra-large\n" };
        if (key.endsWith("ui SIM-1 increase_contrast")) return { stdout: "enabled\n" };
        if (key.includes("serve-sim-ax-settings status")) {
          return {
            stdout:
              '{"reduce-motion":"on","reduce-transparency":"off","show-borders":"off","voiceover":"off","liquid-glass":"tinted","color-filter":"grayscale"}',
          };
        }
        return { code: 1 };
      });
      const detail = yield* readDeviceDetail(ready, "ios", udid);
      expect(detail.settings).toEqual({
        appearance: "dark",
        textSize: "large",
        increaseContrast: true,
        reduceMotion: true,
        reduceTransparency: false,
        showBorders: false,
        voiceOver: false,
        liquidGlass: "tinted",
        colorFilter: "grayscale",
      });
    }),
  );

  it.effect("degrades unreadable values to unknown instead of failing", () =>
    Effect.gen(function* () {
      const { ready } = makeReady(() => ({ code: 1, stderr: "boom" }));
      const detail = yield* readDeviceDetail(ready, "ios", udid);
      expect(detail.settings).toEqual({});
      expect(detail.foregroundApp).toBeNull();
    }),
  );

  it.effect("reads Android settings and the focused package", () =>
    Effect.gen(function* () {
      const { ready } = makeReady((call) => {
        const key = call.args.join(" ");
        if (key.endsWith("cmd uimode night")) return { stdout: "Night mode: yes\n" };
        if (key.endsWith("font_scale")) return { stdout: "0.85\n" };
        if (key.endsWith("animator_duration_scale")) return { stdout: "0\n" };
        if (key.endsWith("wifi_on")) return { stdout: "1\n" };
        if (key.endsWith("dumpsys window")) {
          return {
            stdout:
              "  mFocusedApp=ActivityRecord{155579877 u0 com.example.app/.MainActivity t15}\n  mCurrentFocus=Window{1a2b u0 com.example.app/com.example.app.MainActivity}\n",
          };
        }
        return { code: 1 };
      });
      const detail = yield* readDeviceDetail(ready, "android", "emulator-5554");
      expect(detail.settings).toMatchObject({
        appearance: "dark",
        textSize: "small",
        reduceMotion: true,
        networkEnabled: true,
      });
      expect(detail.foregroundApp).toEqual({ id: "com.example.app" });
    }),
  );

  it.effect(
    "reads Android locale, orientation, location, active IME, root, and mobile-data network diagnostics",
    () =>
      Effect.gen(function* () {
        const { ready, calls } = makeReady((call) => {
          const key = call.args.join(" ");
          if (key.endsWith("wifi_on")) return { stdout: "0\n" };
          if (key.endsWith("mobile_data")) return { stdout: "1\n" };
          if (key.endsWith("airplane_mode_on")) return { stdout: "0\n" };
          if (key.endsWith("http_proxy")) return { stdout: "10.0.2.2:7890\n" };
          if (key.endsWith("dumpsys connectivity")) {
            return {
              stdout:
                "Active default network: 101\nNetworkAgentInfo [MOBILE (LTE)] DNS: [8.8.8.8]\n",
            };
          }
          if (key.endsWith("reverse --list")) return { stdout: "UsbFfs tcp:3000 tcp:3000\n" };
          if (key.endsWith("persist.sys.locale")) return { stdout: "zh-CN\n" };
          if (key.endsWith("default_input_method")) {
            return { stdout: "com.callstack.agentdevice.imehelper/.TestInputMethodService\n" };
          }
          if (key.endsWith("ime list -s")) {
            return {
              stdout:
                "com.callstack.agentdevice.imehelper/.TestInputMethodService\ncom.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME\n",
            };
          }
          if (key.endsWith("id -u")) return { stdout: "0\n" };
          if (key.endsWith("shell wm size")) return { stdout: "Physical size: 1080x2400\n" };
          if (key.endsWith("dumpsys window")) {
            return {
              stdout:
                "  mCurrentRotation=ROTATION_90\n  mCurrentFocus=Window{1 u0 com.demo/.Main}\n",
            };
          }
          if (key.endsWith("dumpsys location")) {
            return { stdout: "  last location=Location[gps 35.676200,139.650300 hAcc=5]\n" };
          }
          return { code: 0, stdout: "" };
        });
        const detail = yield* readDeviceDetail(ready, "android", "emulator-5554");
        expect(detail.settings.networkEnabled).toBe(true);
        expect(detail.settings.networkDiagnostics).toMatchObject({
          activeNetwork: "mobile",
          wifiEnabled: false,
          mobileDataEnabled: true,
          httpProxy: "10.0.2.2:7890",
          reversePorts: ["UsbFfs tcp:3000 tcp:3000"],
        });
        expect(detail.settings.locale).toBe("zh-CN");
        expect(detail.settings.orientation).toBe("landscape_left");
        expect(detail.settings.location).toEqual({ latitude: 35.6762, longitude: 139.6503 });
        expect(detail.settings.rootEnabled).toBe(true);
        // Self-healed stuck agent-device imehelper back to LatinIME
        expect(detail.settings.activeIme).toBe(
          "com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME",
        );
        expect(
          calls.some((call) =>
            call.args.join(" ").includes("ime set com.google.android.inputmethod.latin"),
          ),
        ).toBe(true);
      }),
  );

  it.effect("restores original Android IME after non-ASCII inputText even on helper failure", () =>
    Effect.gen(function* () {
      const { ready, calls } = makeReady((call) => {
        const key = call.args.join(" ");
        if (key.endsWith("default_input_method")) {
          return {
            stdout: "com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME\n",
          };
        }
        if (key.endsWith("ime list -s")) {
          return {
            stdout:
              "com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME\ncom.callstack.agentdevice.imehelper/.TestInputMethodService\n",
          };
        }
        if (key.includes("ACTION_INPUT_TEXT_B64")) {
          return { code: 1, stderr: "broadcast failed" };
        }
        return { code: 0, stdout: "" };
      });
      const result = yield* Effect.flip(
        runDeviceAction(ready, "android", {
          type: "inputText",
          deviceId: "emulator-5554",
          text: "你好世界",
        }),
      );
      expect(result._tag).toBe("DeviceOperationError");
      // Guaranteed restore via Effect.ensuring
      expect(
        calls.some((call) =>
          call.args
            .join(" ")
            .includes(
              "ime set com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME",
            ),
        ),
      ).toBe(true);
    }),
  );

  it.effect(
    "Issue #105: 中文拼音 Gboard 激活时，纯 ASCII URL 与混合文本均走临时 imehelper 精确注入并恢复原输入法",
    () =>
      Effect.gen(function* () {
        const gboard =
          "com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME";
        for (const text of [
          "https://lite.duckduckgo.com/lite/",
          "https://example.com/搜索?q=a&b='1' $(pwd)",
        ]) {
          const { ready, calls } = makeReady((call) => {
            const key = call.args.join(" ");
            if (key.endsWith("default_input_method")) return { stdout: `${gboard}\n` };
            if (key.endsWith("dumpsys input_method")) {
              return {
                stdout: `mCurMethodId=${AGENT_DEVICE_IME_HELPER}\nmBoundToMethod=true\nmInputStarted=true\n`,
              };
            }
            return { code: 0, stdout: "" };
          });
          yield* runDeviceAction(ready, "android", {
            type: "inputText",
            deviceId: "emulator-5554",
            text,
          });
          expect(calls.some((call) => call.args.slice(3, 5).join(" ") === "input text")).toBe(
            false,
          );
          const broadcast = calls.find((call) =>
            call.args.some((arg) => arg.includes("ACTION_INPUT_TEXT_B64")),
          );
          expect(broadcast).toBeDefined();
          expect(broadcast?.args.at(-1)).toBe(Buffer.from(text, "utf8").toString("base64"));
          expect(calls.at(-1)?.args.slice(3)).toEqual(["ime", "set", gboard]);
        }
      }),
  );

  it.effect(
    "Issue #105: 新建 AVD 尚未安装 imehelper 时自动安装内置 APK，等待注册与绑定就绪后再注入并恢复 Gboard",
    () =>
      Effect.gen(function* () {
        const gboard =
          "com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME";
        const apkPath = "/tools/agent-device/android/ime-helper/dist/helper.apk";
        const url = "https://lite.duckduckgo.com/lite/";
        let installed = false;
        let dumpsysPoll = 0;
        const { ready, calls } = makeReady(
          (call) => {
            const key = call.args.join(" ");
            if (key.endsWith("default_input_method")) return { stdout: `${gboard}\n` };
            if (key.includes(`ime enable ${AGENT_DEVICE_IME_HELPER}`)) {
              return installed
                ? { code: 0, stdout: "enabled\n" }
                : { code: 1, stderr: "Unknown id" };
            }
            if (call.args[2] === "install" && call.args[4] === apkPath) {
              installed = true;
              return { code: 0, stdout: "Success\n" };
            }
            if (key.endsWith("ime list -a -s")) {
              return {
                stdout: installed ? `${gboard}\n${AGENT_DEVICE_IME_HELPER}\n` : `${gboard}\n`,
              };
            }
            if (key.endsWith("dumpsys input_method")) {
              dumpsysPoll += 1;
              if (dumpsysPoll === 1) {
                return { stdout: `mCurMethodId=${gboard}\nmBoundToMethod=true\n` };
              }
              if (dumpsysPoll === 2) {
                return {
                  stdout: `mCurMethodId=${AGENT_DEVICE_IME_HELPER}\nmBoundToMethod=true\nmInputStarted=false\n`,
                };
              }
              return {
                stdout: `mCurMethodId=${AGENT_DEVICE_IME_HELPER}\nmBoundToMethod=true\nmInputStarted=true\n`,
              };
            }
            return { code: 0, stdout: "" };
          },
          {
            serveSimAxSettings: null,
            serveSimCli: null,
            agentDeviceImeHelperApk: apkPath,
          },
        );
        const fiber = yield* runDeviceAction(ready, "android", {
          type: "inputText",
          deviceId: "emulator-5554",
          text: url,
        }).pipe(Effect.forkChild);
        yield* TestClock.adjust(Duration.millis(75));
        yield* TestClock.adjust(Duration.millis(75));
        yield* Fiber.join(fiber);

        expect(calls.some((call) => call.args.slice(2).join(" ") === `install -r ${apkPath}`)).toBe(
          true,
        );
        expect(dumpsysPoll).toBe(3);
        const broadcast = calls.find((call) =>
          call.args.some((arg) => arg.includes("ACTION_INPUT_TEXT_B64")),
        );
        expect(broadcast?.args.at(-1)).toBe(Buffer.from(url, "utf8").toString("base64"));
        expect(calls.at(-1)?.args.slice(3)).toEqual(["ime", "set", gboard]);
      }),
  );

  it.effect(
    "Issue #105: AOSP Android 15 缺少 imehelper 且 cmd clipboard 不受支持时，不得静默粘贴旧剪贴板并返回成功",
    () =>
      Effect.gen(function* () {
        const gboard =
          "com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME";
        const url = "https://lite.duckduckgo.com/lite/";
        const { ready, calls } = makeReady((call) => {
          const key = call.args.join(" ");
          if (key.endsWith("default_input_method")) return { stdout: `${gboard}\n` };
          if (key.includes(AGENT_DEVICE_IME_HELPER)) return { code: 1, stderr: "Unknown id" };
          if (key.includes("cmd clipboard set text")) {
            return { code: 0, stderr: "No shell command implementation.\n" };
          }
          return { code: 0, stdout: "" };
        });
        const error = yield* Effect.flip(
          runDeviceAction(ready, "android", {
            type: "inputText",
            deviceId: "emulator-5554",
            text: url,
          }),
        );
        expect(error._tag).toBe("DeviceOperationError");
        expect(JSON.stringify(error)).not.toContain(url);
        expect(calls.some((call) => call.args.includes("279"))).toBe(false);
        expect(
          calls.some(
            (call) =>
              call.args.slice(3, 5).join(" ") === "ime set" &&
              call.args.at(-1) === AGENT_DEVICE_IME_HELPER,
          ),
        ).toBe(false);
      }),
  );

  it.live(
    "Issue #105: 缺少 imehelper 时本机模拟器回退 gRPC 剪贴板写入并发送 KEYCODE_PASTE，绕过中文输入法",
    () =>
      Effect.gen(function* () {
        const gboard =
          "com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME";
        const url = "https://lite.duckduckgo.com/lite/";
        let receivedClip = "";
        const server = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<{ readonly server: NodeHttp2.Http2Server; readonly port: number }>(
                (resolve, reject) => {
                  const s = NodeHttp2.createServer();
                  s.on("stream", (stream) => {
                    const chunks: Buffer[] = [];
                    stream.on("data", (chunk: Buffer | string) => {
                      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                    });
                    stream.on("end", () => {
                      const raw = Buffer.concat(chunks);
                      const msgLen = raw.readUInt32BE(1);
                      receivedClip = decodeEmulatorClipData(raw.subarray(5, 5 + msgLen));
                      stream.respond(
                        { ":status": 200, "content-type": "application/grpc" },
                        { waitForTrailers: true },
                      );
                      stream.on("wantTrailers", () => {
                        stream.sendTrailers({ "grpc-status": "0" });
                      });
                      stream.end(Buffer.alloc(5));
                    });
                  });
                  s.once("error", reject);
                  s.listen(0, "127.0.0.1", () => {
                    const addr = s.address();
                    if (!addr || typeof addr === "string") {
                      reject(new Error("gRPC mock server did not bind"));
                      return;
                    }
                    resolve({ server: s, port: addr.port });
                  });
                },
              ),
          ),
          ({ server }) => Effect.sync(() => server.close()),
        );

        const { ready, calls } = makeReady(
          (call) => {
            const key = call.args.join(" ");
            if (key.endsWith("default_input_method")) return { stdout: `${gboard}\n` };
            if (key.includes(AGENT_DEVICE_IME_HELPER)) return { code: 1, stderr: "Unknown id" };
            if (call.args[2] === "emu" && call.args[3] === "grpc") {
              return { code: 0, stdout: `port: ${server.port}\n` };
            }
            return { code: 0, stdout: "" };
          },
          {
            serveSimAxSettings: null,
            serveSimCli: null,
            localEmulatorGrpc: true,
          },
        );

        yield* runDeviceAction(ready, "android", {
          type: "inputText",
          deviceId: "emulator-59998",
          text: url,
        });
        expect(receivedClip).toBe(url);
        expect(calls.some((call) => call.args.includes("clipboard"))).toBe(false);
        expect(calls.at(-1)?.args.slice(3)).toEqual(["input", "keyevent", "279"]);
      }).pipe(Effect.scoped),
  );

  it("解析 Android 辅助输入法绑定状态并按码点切分超长文本", () => {
    expect(parseAndroidImeHelperBinding(undefined)).toBe("unknown");
    expect(parseAndroidImeHelperBinding("")).toBe("unknown");
    expect(parseAndroidImeHelperBinding("unrelated output")).toBe("unknown");
    expect(
      parseAndroidImeHelperBinding(
        "mCurMethodId=com.google.android.inputmethod.latin/.LatinIME\nmBoundToMethod=true",
      ),
    ).toBe("pending");
    expect(
      parseAndroidImeHelperBinding(
        `mCurMethodId=${AGENT_DEVICE_IME_HELPER}\nmBoundToMethod=false\nmCurMethod=null`,
      ),
    ).toBe("pending");
    expect(
      parseAndroidImeHelperBinding(
        `mCurMethodId=${AGENT_DEVICE_IME_HELPER}\nmBoundToMethod=true\nmInputStarted=false`,
      ),
    ).toBe("bound_waiting_input");
    expect(
      parseAndroidImeHelperBinding(
        `mCurMethodId=${AGENT_DEVICE_IME_HELPER}\nmBoundToMethod=true\nmInputStarted=true`,
      ),
    ).toBe("ready");

    expect(splitTextForAndroidImeHelper("https://lite.duckduckgo.com/lite/")).toEqual([
      "https://lite.duckduckgo.com/lite/",
    ]);
    const emojis = "🌊".repeat(1030);
    const chunks = splitTextForAndroidImeHelper(emojis);
    expect(chunks).toHaveLength(2);
    expect(Array.from(chunks[0]!)).toHaveLength(1024);
    expect(Array.from(chunks[1]!)).toHaveLength(6);
    expect(chunks.join("")).toBe(emojis);
  });

  it("normalizes locales, parses am get-config active locale, and distinguishes connectivity", () => {
    expect(normalizeDeviceLocale("zh")).toEqual({
      bcp47: "zh-CN",
      language: "zh",
      country: "CN",
      iosLocale: "zh_CN",
    });
    expect(parseAndroidActiveLocale("config: mcc310-mnc260-zh-rCN-ldltr-sw411dp-w411dp")).toBe(
      "zh-CN",
    );
    expect(parseAndroidActiveLocale("config: mcc310-mnc260-en-rUS-ldltr-sw411dp")).toBe("en-US");
    expect(parseAndroidActiveLocale("config: b+zh+Hans+CN-ldltr")).toBe("zh-CN");
    expect(
      parseAndroidNetworkDiagnostics({
        wifiOn: "0",
        mobileData: "1",
        airplaneMode: "1",
      }),
    ).toMatchObject({ networkEnabled: false, diagnostics: { activeNetwork: "none" } });
    expect(
      parseAndroidNetworkDiagnostics({
        wifiOn: "0",
        mobileData: "1",
        airplaneMode: "0",
      }),
    ).toMatchObject({ networkEnabled: true, diagnostics: { activeNetwork: "mobile" } });
  });
});
