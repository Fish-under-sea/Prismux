import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@prismux/core-shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { beforeEach, vi } from "vite-plus/test";

const {
  appendSwitchMock,
  getSwitchValueMock,
  hasSwitchMock,
  registerSchemesMock,
  setDesktopNameMock,
  mkdirSyncMock,
  writeFileSyncMock,
  copyFileSyncMock,
  execFileSyncMock,
  readFileSyncMock,
  symlinkSyncMock,
} = vi.hoisted(() => ({
  appendSwitchMock: vi.fn(),
  getSwitchValueMock: vi.fn(),
  hasSwitchMock: vi.fn(),
  registerSchemesMock: vi.fn(),
  setDesktopNameMock: vi.fn(),
  mkdirSyncMock: vi.fn(),
  writeFileSyncMock: vi.fn(),
  copyFileSyncMock: vi.fn(),
  execFileSyncMock: vi.fn(),
  readFileSyncMock: vi.fn(),
  symlinkSyncMock: vi.fn(),
}));

vi.mock("electron", () => ({
  app: {
    setDesktopName: setDesktopNameMock,
    getVersion: () => "0.0.37",
    isPackaged: true,
    getAppPath: () => "/tmp/.mount_T3/resources/app.asar",
    commandLine: {
      appendSwitch: appendSwitchMock,
      getSwitchValue: getSwitchValueMock,
      hasSwitch: hasSwitchMock,
    },
  },
  protocol: {
    registerSchemesAsPrivileged: registerSchemesMock,
  },
}));

vi.mock("node:fs", () => ({
  readFileSync: readFileSyncMock,
  mkdirSync: mkdirSyncMock,
  writeFileSync: writeFileSyncMock,
  copyFileSync: copyFileSyncMock,
  symlinkSync: symlinkSyncMock,
}));

vi.mock("node:child_process", () => ({
  execFileSync: execFileSyncMock,
}));

import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopPreReadyPlatform from "./DesktopPreReadyPlatform.ts";

describe("DesktopPreReadyPlatform", () => {
  beforeEach(() => {
    appendSwitchMock.mockReset();
    getSwitchValueMock.mockReset();
    hasSwitchMock.mockReset();
    registerSchemesMock.mockReset();
    setDesktopNameMock.mockReset();
    mkdirSyncMock.mockReset();
    writeFileSyncMock.mockReset();
    copyFileSyncMock.mockReset();
    execFileSyncMock.mockReset();
    readFileSyncMock.mockReset().mockReturnValue("{}");
    symlinkSyncMock.mockReset();
  });

  it.effect("persists Linux scaling synchronously across relaunches and settings rewrites", () => {
    vi.stubEnv("PRISMUX_HOME", "/isolated");
    vi.stubEnv("VITE_DEV_SERVER_URL", "");
    const settingsPath = "/isolated/userdata/desktop-settings.json";
    const files = new Map([[settingsPath, "{}"]]);
    const commandLine = new Map<string, string>();
    readFileSyncMock.mockImplementation((path: string) => {
      const contents = files.get(path);
      if (contents === undefined) throw new Error("ENOENT");
      return contents;
    });
    writeFileSyncMock.mockImplementation((path: string, contents: string) => {
      files.set(path, contents);
    });
    hasSwitchMock.mockImplementation((name: string) => commandLine.has(name));
    getSwitchValueMock.mockImplementation((name: string) => commandLine.get(name) ?? "");
    appendSwitchMock.mockImplementation((name: string, value: string) => {
      commandLine.set(name, value);
    });
    const launch = Effect.gen(function* () {
      const startup = Promise.resolve().then(() => commandLine.get("force-device-scale-factor"));
      yield* DesktopPreReadyPlatform.make;
      return yield* Effect.promise(() => startup);
    });

    return Effect.gen(function* () {
      for (const explicitScale of ["1.75", "1"]) {
        commandLine.clear();
        commandLine.set("force-device-scale-factor", explicitScale);
        appendSwitchMock.mockClear();
        assert.equal(yield* launch, explicitScale);
        assert.isFalse(
          appendSwitchMock.mock.calls.some(([name]) => name === "force-device-scale-factor"),
        );

        // The settings service discards fields it does not own when rewriting its document.
        files.set(settingsPath, JSON.stringify({ linuxPasswordStore: "basic" }));
        commandLine.clear();
        assert.equal(yield* launch, explicitScale);
      }
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())),
    );
  });

  it.effect.each([
    { previousEntry: undefined, label: "missing" },
    { previousEntry: 'Exec="/Applications/deleted-previous.AppImage" %U', label: "stale" },
  ])("prepares a $label Linux desktop entry before startup yields", ({ previousEntry }) => {
    vi.stubEnv("VITE_DEV_SERVER_URL", "");
    getSwitchValueMock.mockReturnValue("");
    let desktopName = "prismux.desktop";
    let desktopEntry = previousEntry;
    let iconInstalled = false;
    const iconSource = "/tmp/.mount_T3/resources/app.asar/apps/desktop/prod-resources/icon.png";
    const iconPath = "/xdg/icons/io.prismux.desktop.desktop.png";
    const iconBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    readFileSyncMock.mockImplementation((path: string) => {
      if (path === iconSource) return iconBytes;
      return "{}";
    });
    setDesktopNameMock.mockImplementation((name: string) => {
      desktopName = name;
    });
    writeFileSyncMock.mockImplementation((path: string, contents: string | Buffer) => {
      if (path === "/xdg/applications/io.prismux.desktop.desktop") desktopEntry = String(contents);
      if (path === iconPath) iconInstalled = Buffer.compare(Buffer.from(contents), iconBytes) === 0;
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const portalIdentity = Promise.resolve().then(() => ({
          desktopName,
          desktopEntry,
          iconInstalled,
        }));
        yield* Layer.build(
          DesktopPreReadyPlatform.layer.pipe(
            Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
            Layer.provide(
              DesktopConfig.layerTest({
                XDG_DATA_HOME: "/xdg",
                APPIMAGE: "/Applications/current.AppImage",
              }),
            ),
          ),
        );
        const identity = yield* Effect.promise(() => portalIdentity);
        assert.equal(identity.desktopName, "io.prismux.desktop.desktop");
        assert.include(identity.desktopEntry ?? "", "Exec=/Applications/current.AppImage %U");
        assert.include(identity.desktopEntry ?? "", "Name=Prismux");
        assert.include(identity.desktopEntry ?? "", "MimeType=x-scheme-handler/prismux;");
        assert.include(
          identity.desktopEntry ?? "",
          "Icon=/xdg/icons/io.prismux.desktop.desktop.png",
        );
        assert.equal(
          copyFileSyncMock.mock.calls.length,
          0,
          "icon must not be copied out of the app bundle",
        );
        assert.isTrue(identity.iconInstalled, "icon must be written from the bundled bytes");
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
  });

  it.effect.each([
    { relaunchedByUpdater: "true", restored: true },
    { relaunchedByUpdater: "", restored: false },
  ])(
    "restores the versioned AppImage path an update removed (updater relaunch: $relaunchedByUpdater)",
    ({ relaunchedByUpdater, restored }) => {
      vi.stubEnv("VITE_DEV_SERVER_URL", "");
      getSwitchValueMock.mockReturnValue("");
      const entryPath = "/xdg/applications/io.prismux.desktop.desktop";
      const files = new Map([[entryPath, "Exec=/Applications/Prismux-0.1.8-x86_64.AppImage %U\n"]]);
      readFileSyncMock.mockImplementation((path: string) => files.get(path) ?? "{}");
      writeFileSyncMock.mockImplementation((path: string, contents: string | Buffer) => {
        files.set(path, String(contents));
      });

      return Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(
            DesktopPreReadyPlatform.layer.pipe(
              Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
              Layer.provide(
                DesktopConfig.layerTest({
                  XDG_DATA_HOME: "/xdg",
                  APPIMAGE: "/Applications/Prismux-x86_64.AppImage",
                  APPIMAGE_SILENT_INSTALL: relaunchedByUpdater,
                }),
              ),
            ),
          );
          assert.deepEqual(
            symlinkSyncMock.mock.calls,
            restored
              ? [["Prismux-x86_64.AppImage", "/Applications/Prismux-0.1.8-x86_64.AppImage"]]
              : [],
          );
          assert.include(files.get(entryPath), "Exec=/Applications/Prismux-x86_64.AppImage %U");
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
    },
  );

  it.effect("points the early portal entry at a configured distribution launcher", () => {
    vi.stubEnv("VITE_DEV_SERVER_URL", "");
    getSwitchValueMock.mockReturnValue("");

    return Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(
          DesktopPreReadyPlatform.layer.pipe(
            Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
            Layer.provide(
              DesktopConfig.layerTest({
                XDG_DATA_HOME: "/xdg",
                APPIMAGE: "/Applications/current.AppImage",
                PRISMUX_DESKTOP_LAUNCHER_PATH: " /opt/Prismux Desktop/prismux ",
              }),
            ),
          ),
        );
        const entry = writeFileSyncMock.mock.calls.find(
          ([path]) => path === "/xdg/applications/io.prismux.desktop.desktop",
        )?.[1];
        assert.include(entry, 'Exec="/opt/Prismux Desktop/prismux" %U');
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
  });

  it.effect("acquires a synchronous pre-ready layer before an asynchronous startup layer", () =>
    Effect.gen(function* () {
      class AsyncLayer extends Context.Service<AsyncLayer, { readonly ready: true }>()(
        "@prismux/desktop/app/DesktopPreReadyPlatform.test/AsyncLayer",
      ) {}

      const events: Array<string> = [];
      registerSchemesMock.mockImplementation(() => {
        events.push("pre-ready");
      });

      const layerPreReady = DesktopPreReadyPlatform.layer.pipe(
        Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
      );

      const layerAsync = Layer.effect(
        AsyncLayer,
        Effect.promise(() => Promise.resolve()).pipe(
          Effect.map(() => {
            events.push("async");
            return { ready: true as const };
          }),
        ),
      );

      const layerRuntime = layerAsync.pipe(
        Layer.flatMap((asyncContext) => Layer.succeedContext(asyncContext)),
        Layer.provideMerge(layerPreReady),
      );

      const result = yield* Effect.all({
        async: AsyncLayer,
        preReady: DesktopPreReadyPlatform.DesktopPreReadyElectronOptions,
      }).pipe(Effect.provide(layerRuntime));

      assert.deepEqual(result, {
        async: { ready: true },
        preReady: {
          linux: null,
          linuxPasswordStoreCommandLine: null,
        },
      });
      assert.deepEqual(events, ["pre-ready", "async"]);
      assert.equal(registerSchemesMock.mock.calls.length, 1);
      assert.deepEqual(appendSwitchMock.mock.calls, [["disk-cache-size", "268435456"]]);
      assert.equal(setDesktopNameMock.mock.calls.length, 0);
    }),
  );

  it.effect(
    "enables PlatformHEVCDecoderSupport and disables DirectComposition video overlays on Windows, caps disk-cache-size, and raises V8 heap ceiling without clobbering existing switches",
    () =>
      Effect.gen(function* () {
        // Case 1: no existing enable-features, dcomp overlay switch, disk-cache-size, or js-flags switch
        hasSwitchMock.mockReturnValue(false);
        getSwitchValueMock.mockReturnValue("");
        yield* DesktopPreReadyPlatform.make;
        assert.deepEqual(appendSwitchMock.mock.calls, [
          ["enable-features", "PlatformHEVCDecoderSupport"],
          ["disable-direct-composition-video-overlays"],
          ["disk-cache-size", "268435456"],
          ["js-flags", "--max-old-space-size=4096"],
        ]);

        // Case 2: existing enable-features gets merged cleanly; remaining switches appended
        appendSwitchMock.mockClear();
        hasSwitchMock.mockImplementation((name: string) => name === "enable-features");
        getSwitchValueMock.mockImplementation((name: string) =>
          name === "enable-features" ? "HardwareMediaKeyHandling,WebGPU" : "",
        );
        yield* DesktopPreReadyPlatform.make;
        assert.deepEqual(appendSwitchMock.mock.calls, [
          ["enable-features", "HardwareMediaKeyHandling,WebGPU,PlatformHEVCDecoderSupport"],
          ["disable-direct-composition-video-overlays"],
          ["disk-cache-size", "268435456"],
          ["js-flags", "--max-old-space-size=4096"],
        ]);

        // Case 3: all switches already present -> no duplicate append
        appendSwitchMock.mockClear();
        hasSwitchMock.mockImplementation(
          (name: string) =>
            name === "enable-features" ||
            name === "disable-direct-composition-video-overlays" ||
            name === "disk-cache-size" ||
            name === "js-flags",
        );
        getSwitchValueMock.mockImplementation((name: string) =>
          name === "enable-features"
            ? "WebGPU,PlatformHEVCDecoderSupport"
            : name === "disk-cache-size"
              ? "536870912"
              : name === "js-flags"
                ? "--max-old-space-size=8192"
                : "",
        );
        yield* DesktopPreReadyPlatform.make;
        assert.equal(appendSwitchMock.mock.calls.length, 0);

        // Case 4: explicit opt-out env allows DirectComposition video overlays
        assert.equal(
          DesktopPreReadyPlatform.shouldAppendWindowsDisableDCompVideoOverlaysSwitch(
            { hasSwitch: () => false },
            { PRISMUX_ALLOW_DCOMP_VIDEO_OVERLAYS: "1" },
          ),
          false,
        );
      }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect(
    "skips rewriting Linux icon and desktop entry when on-disk contents are unchanged",
    () => {
      vi.stubEnv("VITE_DEV_SERVER_URL", "");
      getSwitchValueMock.mockReturnValue("");
      const iconSource = "/tmp/.mount_T3/resources/app.asar/apps/desktop/prod-resources/icon.png";
      const iconPath = "/xdg/icons/io.prismux.desktop.desktop.png";
      const desktopEntryPath = "/xdg/applications/io.prismux.desktop.desktop";
      let sourceIconBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
      const files = new Map<string, string | Buffer>();

      readFileSyncMock.mockImplementation((target: string) => {
        if (target === iconSource) return sourceIconBytes;
        const stored = files.get(target);
        if (stored !== undefined) return stored;
        throw new Error("ENOENT");
      });
      writeFileSyncMock.mockImplementation((target: string, contents: string | Buffer) => {
        files.set(target, Buffer.isBuffer(contents) ? Buffer.from(contents) : String(contents));
      });

      const runLaunch = (appImagePath: string) =>
        Layer.build(
          DesktopPreReadyPlatform.layer.pipe(
            Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
            Layer.provide(
              DesktopConfig.layerTest({
                XDG_DATA_HOME: "/xdg",
                APPIMAGE: appImagePath,
              }),
            ),
          ),
        );

      return Effect.scoped(
        Effect.gen(function* () {
          // 1st launch: writes both icon and .desktop entry.
          yield* runLaunch("/Applications/Prismux-1.AppImage");
          assert.deepEqual(
            writeFileSyncMock.mock.calls.map(([target]) => target),
            [iconPath, desktopEntryPath],
          );

          // 2nd launch with identical inputs: skips both writes completely.
          writeFileSyncMock.mockClear();
          yield* runLaunch("/Applications/Prismux-1.AppImage");
          assert.deepEqual(writeFileSyncMock.mock.calls, []);

          // 3rd launch with updated AppImage path: only rewrites .desktop, skips unchanged icon.
          writeFileSyncMock.mockClear();
          yield* runLaunch("/Applications/Prismux-2.AppImage");
          assert.deepEqual(
            writeFileSyncMock.mock.calls.map(([target]) => target),
            [desktopEntryPath],
          );

          // 4th launch with updated icon bytes: only rewrites icon, skips unchanged .desktop.
          writeFileSyncMock.mockClear();
          sourceIconBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 9, 9, 9, 9]);
          yield* runLaunch("/Applications/Prismux-2.AppImage");
          assert.deepEqual(
            writeFileSyncMock.mock.calls.map(([target]) => target),
            [iconPath],
          );
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
    },
  );
});
