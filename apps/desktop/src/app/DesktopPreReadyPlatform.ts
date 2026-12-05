// @effect-diagnostics nodeBuiltinImport:off - pre-ready Electron setup reads settings, prepares the Linux desktop entry, and asks Hyprland for its version synchronously before app services are available.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as Electron from "electron";
import * as HostProcess from "@prismux/core-shared/HostProcess";

import * as DesktopEarlyElectronStartup from "./DesktopEarlyElectronStartup.ts";
import { trimmedString } from "./DesktopConfig.ts";
import { resolveDesktopAppBranding } from "./DesktopEnvironment.ts";
import {
  renderUrlHandlerDesktopEntry,
  replacedVersionedAppImagePath,
} from "./DesktopLinuxUrlHandler.ts";
import * as ElectronProtocol from "../electron/ElectronProtocol.ts";

const WINDOWS_HEVC_DECODER_FEATURE = "PlatformHEVCDecoderSupport";
export const WINDOWS_DISABLE_DCOMP_VIDEO_OVERLAYS_SWITCH =
  "disable-direct-composition-video-overlays";
export const DEFAULT_DISK_CACHE_SIZE_BYTES = 268_435_456;

function parseFeatureListNames(value: string | null): ReadonlyArray<string> {
  return (value ?? "").split(",").flatMap((entry) => entry.trim().match(/^\*?([^<:]+)/)?.[1] ?? []);
}

export function resolveWindowsEnableFeaturesSwitch(
  existingEnableFeatures: string | null,
): string | null {
  if (parseFeatureListNames(existingEnableFeatures).includes(WINDOWS_HEVC_DECODER_FEATURE)) {
    return null;
  }
  const trimmed = existingEnableFeatures?.trim() ?? "";
  return trimmed.length === 0
    ? WINDOWS_HEVC_DECODER_FEATURE
    : `${trimmed},${WINDOWS_HEVC_DECODER_FEATURE}`;
}

export function shouldAppendWindowsDisableDCompVideoOverlaysSwitch(
  commandLine: Pick<DesktopPreReadyCommandLineReader, "hasSwitch">,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env["PRISMUX_ALLOW_DCOMP_VIDEO_OVERLAYS"] === "1") {
    return false;
  }
  return !commandLine.hasSwitch(WINDOWS_DISABLE_DCOMP_VIDEO_OVERLAYS_SWITCH);
}

export function resolveDiskCacheSizeSwitch(existingDiskCacheSize: string | null): string | null {
  if (existingDiskCacheSize !== null && existingDiskCacheSize.trim().length > 0) {
    return null;
  }
  return String(DEFAULT_DISK_CACHE_SIZE_BYTES);
}

export interface DesktopPreReadyCommandLineReader {
  readonly hasSwitch: (switchName: string) => boolean;
  readonly getSwitchValue: (switchName: string) => string;
}

function readCommandLineSwitchValue(
  commandLine: DesktopPreReadyCommandLineReader,
  switchName: string,
): string | null {
  if (!commandLine.hasSwitch(switchName)) {
    return null;
  }

  const value = commandLine.getSwitchValue(switchName).trim();
  return value.length > 0 ? value : null;
}

export const resolveEarlyLinuxElectronOptionsFromProcess = (
  homeDirectory: string,
): DesktopEarlyElectronStartup.EarlyLinuxElectronOptions =>
  DesktopEarlyElectronStartup.resolveEarlyLinuxElectronOptions({
    env: process.env,
    homeDirectory,
    joinPath: NodePath.posix.join,
    readFileString: (path) => NodeFS.readFileSync(path, "utf8"),
  });

export class DesktopPreReadyElectronOptions extends Context.Service<
  DesktopPreReadyElectronOptions,
  {
    readonly linux: DesktopEarlyElectronStartup.EarlyLinuxElectronOptions | null;
    readonly linuxPasswordStoreCommandLine: string | null;
  }
>()("@prismux/desktop/app/DesktopPreReadyPlatform/DesktopPreReadyElectronOptions") {}

const LinuxDesktopEntryConfig = Config.all({
  xdgDataHome: trimmedString("XDG_DATA_HOME"),
  launcherPath: trimmedString("PRISMUX_DESKTOP_LAUNCHER_PATH"),
  appImagePath: trimmedString("APPIMAGE"),
  // electron-updater sets this on the AppImage it relaunches after installing an update.
  relaunchedByUpdater: trimmedString("APPIMAGE_SILENT_INSTALL"),
});

/** @public */
export const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const linuxDesktopEntryConfig = yield* LinuxDesktopEntryConfig;
  return yield* Effect.sync((): DesktopPreReadyElectronOptions["Service"] => {
    const linuxPasswordStoreCommandLine =
      platform === "linux"
        ? readCommandLineSwitchValue(Electron.app.commandLine, "password-store")
        : null;
    const linux =
      platform === "linux" ? resolveEarlyLinuxElectronOptionsFromProcess(homeDirectory) : null;

    if (linux !== null) {
      DesktopEarlyElectronStartup.restoreEarlyLinuxDeviceScaleFactor({
        env: process.env,
        homeDirectory,
        joinPath: NodePath.posix.join,
        commandLine: Electron.app.commandLine,
        readFileString: (path) => NodeFS.readFileSync(path, "utf8"),
        writeFileString: (path, value) => {
          NodeFS.mkdirSync(NodePath.posix.dirname(path), { recursive: true });
          NodeFS.writeFileSync(path, value, "utf8");
        },
      });
      // The portal also requires a valid desktop entry. An AppImage update may
      // have removed the executable referenced by the previous launch's entry.
      try {
        const applicationsDir = NodePath.posix.join(
          Option.getOrElse(linuxDesktopEntryConfig.xdgDataHome, () =>
            NodePath.posix.join(homeDirectory, ".local", "share"),
          ),
          "applications",
        );
        const iconPath = Electron.app.isPackaged
          ? NodePath.posix.join(
              applicationsDir,
              "..",
              "icons",
              `${linux.linuxDesktopEntryName}.png`,
            )
          : undefined;
        if (iconPath !== undefined) {
          try {
            const sourceIconBytes = NodeFS.readFileSync(
              NodePath.posix.join(
                Electron.app.getAppPath(),
                "apps/desktop/prod-resources/icon.png",
              ),
            );
            let iconUnchanged = false;
            if (Buffer.isBuffer(sourceIconBytes)) {
              try {
                const existingIconBytes = NodeFS.readFileSync(iconPath);
                iconUnchanged =
                  Buffer.isBuffer(existingIconBytes) &&
                  existingIconBytes.length === sourceIconBytes.length &&
                  existingIconBytes.equals(sourceIconBytes);
              } catch {}
            }
            if (!iconUnchanged) {
              NodeFS.mkdirSync(NodePath.posix.dirname(iconPath), { recursive: true });
              // Electron's copyFileSync from app.asar extracts to a temp file it never deletes.
              NodeFS.writeFileSync(iconPath, sourceIconBytes);
            }
          } catch {}
        }
        const desktopEntryPath = NodePath.posix.join(applicationsDir, linux.linuxDesktopEntryName);
        let existingDesktopEntry: string | undefined;
        try {
          const rawExisting = NodeFS.readFileSync(desktopEntryPath, "utf8");
          if (typeof rawExisting === "string") {
            existingDesktopEntry = rawExisting;
          }
        } catch {}
        const { appImagePath } = linuxDesktopEntryConfig;
        if (
          Option.isSome(appImagePath) &&
          Option.isNone(linuxDesktopEntryConfig.launcherPath) &&
          Option.contains(linuxDesktopEntryConfig.relaunchedByUpdater, "true") &&
          existingDesktopEntry !== undefined
        ) {
          try {
            const replacedPath = replacedVersionedAppImagePath({
              previousEntry: existingDesktopEntry,
              appImagePath: appImagePath.value,
            });
            // Relative, so the pair survives a moved folder; symlink never overwrites a file.
            if (replacedPath !== null) {
              NodeFS.symlinkSync(NodePath.posix.basename(appImagePath.value), replacedPath);
            }
          } catch {}
        }
        const nextDesktopEntry = renderUrlHandlerDesktopEntry({
          displayName: resolveDesktopAppBranding({
            isDevelopment: linux.isDevelopment,
            appVersion: Electron.app.getVersion(),
          }).displayName,
          execTarget:
            Option.getOrUndefined(
              Option.orElse(
                linuxDesktopEntryConfig.launcherPath,
                () => linuxDesktopEntryConfig.appImagePath,
              ),
            ) ?? process.execPath,
          scheme: ElectronProtocol.getDesktopScheme(linux.isDevelopment),
          ...(iconPath === undefined ? {} : { iconPath }),
        });
        if (existingDesktopEntry !== nextDesktopEntry) {
          NodeFS.mkdirSync(applicationsDir, { recursive: true });
          NodeFS.writeFileSync(desktopEntryPath, nextDesktopEntry, "utf8");
        }
      } catch {}
      // Chromium caches portal identity; set it before any asynchronous initialization.
      Electron.app.setDesktopName(linux.linuxDesktopEntryName);
      if (linux.passwordStore !== null && linuxPasswordStoreCommandLine === null) {
        Electron.app.commandLine.appendSwitch("password-store", linux.passwordStore);
      }
      // Chromium keeps only the last --disable-features value, so pass the merged list.
      const disableFeatures = DesktopEarlyElectronStartup.resolveLinuxDisableFeaturesSwitch({
        env: process.env,
        ozonePlatform: readCommandLineSwitchValue(Electron.app.commandLine, "ozone-platform"),
        enableFeatures: readCommandLineSwitchValue(Electron.app.commandLine, "enable-features"),
        disableFeatures: readCommandLineSwitchValue(Electron.app.commandLine, "disable-features"),
        readHyprctlVersionJson: () =>
          NodeChildProcess.execFileSync("hyprctl", ["version", "-j"], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
            timeout: 1000,
            maxBuffer: 64 * 1024,
          }),
      });
      if (disableFeatures !== null) {
        Electron.app.commandLine.appendSwitch("disable-features", disableFeatures);
      }
    }

    if (platform === "win32") {
      // Enable Chromium Windows Media Foundation HEVC/H.265 hardware decoding for 4K video wallpapers.
      const nextEnableFeatures = resolveWindowsEnableFeaturesSwitch(
        readCommandLineSwitchValue(Electron.app.commandLine, "enable-features"),
      );
      if (nextEnableFeatures !== null) {
        Electron.app.commandLine.appendSwitch("enable-features", nextEnableFeatures);
      }
      // Prevent Windows DWM DirectComposition MPO video underlay promotion/demotion thrashing
      // against full-window Liquid Glass backdrop-filter & SVG shell cutouts, which causes
      // whole-window and video wallpaper flickering on 4K/high-FPS wallpapers while keeping
      // full GPU hardware video decoding & ANGLE D3D11 compositing active.
      if (shouldAppendWindowsDisableDCompVideoOverlaysSwitch(Electron.app.commandLine)) {
        Electron.app.commandLine.appendSwitch(WINDOWS_DISABLE_DCOMP_VIDEO_OVERLAYS_SWITCH);
      }
    }

    // Cap Chromium's HTTP disk cache to 256 MiB unless explicitly overridden on the command line.
    const nextDiskCacheSize = resolveDiskCacheSizeSwitch(
      readCommandLineSwitchValue(Electron.app.commandLine, "disk-cache-size"),
    );
    if (nextDiskCacheSize !== null) {
      Electron.app.commandLine.appendSwitch("disk-cache-size", nextDiskCacheSize);
    }

    // Prevent Electron 44 renderer V8 old-space OOM/crash spikes during long multi-thread sessions.
    if (
      platform === "win32" &&
      !Electron.app.commandLine.hasSwitch("js-flags")
    ) {
      Electron.app.commandLine.appendSwitch("js-flags", "--max-old-space-size=4096");
    }

    return { linux, linuxPasswordStoreCommandLine };
  });
}).pipe(Effect.withSpan("desktop.electron.configureBeforeReady"));

// Complete scheme privileges and switches before later layers can observe app readiness.
export const layer = Layer.mergeAll(
  ElectronProtocol.layerSchemePrivileges,
  Layer.effect(DesktopPreReadyElectronOptions, make),
);
