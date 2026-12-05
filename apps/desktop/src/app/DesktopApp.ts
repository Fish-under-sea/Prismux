import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as NetService from "@prismux/core-shared/Net";
import type { PrismuxTrayAction, PrismuxTrayActionPayload } from "@prismux/core-contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Electron from "electron";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as IpcChannels from "../ipc/channels.ts";
import { installDesktopIpcHandlers } from "../ipc/DesktopIpcHandlers.ts";
import * as DesktopAppActivation from "./DesktopAppActivation.ts";
import * as DesktopAppIdentity from "./DesktopAppIdentity.ts";
import * as DesktopAppLinks from "./DesktopAppLinks.ts";
import * as DesktopCliShim from "./DesktopCliShim.ts";
import * as DesktopCliCommand from "./DesktopCliCommand.ts";
import * as DesktopApplicationMenu from "../window/DesktopApplicationMenu.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as PreviewPasskeys from "../preview/Passkeys.ts";
import * as DesktopBackendManager from "../backend/DesktopBackendManager.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopHomeOwner from "../backend/DesktopHomeOwner.ts";
import * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLegacyLocalStorage from "./DesktopLegacyLocalStorage.ts";
import * as DesktopLifecycle from "./DesktopLifecycle.ts";
import * as DesktopLinuxUrlHandler from "./DesktopLinuxUrlHandler.ts";
import * as DesktopObservability from "./DesktopObservability.ts";
import * as DesktopPreReadyPlatform from "./DesktopPreReadyPlatform.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopShellEnvironment from "../shell/DesktopShellEnvironment.ts";
import * as DesktopStartupRecovery from "./DesktopStartupRecovery.ts";
import * as DesktopState from "./DesktopState.ts";
import * as DesktopSnapShot from "../snapShot/DesktopSnapShot.ts";
import * as DesktopWslBackend from "../wsl/DesktopWslBackend.ts";
import * as DesktopRendererHistory from "../telemetry/DesktopRendererHistory.ts";
import * as PrismuxDaemonService from "../prismux/PrismuxDaemonService.ts";
import {
  destroySharedPrismuxTrayController,
  initSharedPrismuxTrayController,
  queuePendingPrismuxTrayAction,
  resolvePrismuxTrayIconCandidatePaths,
  takePendingPrismuxTrayAction,
  updateSharedPrismuxTrayMobileUrl,
} from "../prismux/PrismuxTrayController.ts";
import * as HostProcess from "@prismux/core-shared/HostProcess";
import { msg } from "gt-i18n";
import { m } from "../i18n/messages.ts";

const DEFAULT_DESKTOP_BACKEND_PORT = 3773;
const MAX_TCP_PORT = 65_535;
const DESKTOP_BACKEND_PORT_PROBE_HOSTS = ["127.0.0.1", "0.0.0.0", "::"] as const;
export const DAEMON_BEARER_TOKEN_TIMEOUT = Duration.seconds(15);

const LinuxDesktopSessionConfig = Config.all({
  current: Config.String("XDG_CURRENT_DESKTOP").pipe(Config.option),
  session: Config.String("XDG_SESSION_DESKTOP").pipe(Config.option),
});

const makeDesktopRunId = SecureRandom.SecureRandom.pipe(
  Effect.flatMap((random) => random.uuidV4()),
  Effect.map((value) => value.replaceAll("-", "").slice(0, 12)),
);

export class DesktopBackendPortUnavailableError extends Schema.TaggedError<DesktopBackendPortUnavailableError>()(
  "DesktopBackendPortUnavailableError",
  {
    startPort: Schema.Int,
    maxPort: Schema.Int,
    hosts: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `No desktop backend port is available on hosts ${this.hosts.join(", ")} between ${this.startPort} and ${this.maxPort}.`;
  }
}

export class DesktopDevelopmentBackendPortRequiredError extends Schema.TaggedError<DesktopDevelopmentBackendPortRequiredError>()(
  "DesktopDevelopmentBackendPortRequiredError",
  {},
) {
  override get message(): string {
    return "PRISMUX_PORT is required in desktop development.";
  }
}

const { logInfo: logBootstrapInfo, logWarning: logBootstrapWarning } =
  DesktopObservability.makeComponentLogger("desktop-bootstrap");

const { logInfo: logStartupInfo, logError: logStartupError } =
  DesktopObservability.makeComponentLogger("desktop-startup");

const resolveDesktopBackendPort = Effect.fn("resolveDesktopBackendPort")(function* (
  configuredPort: Option.Option<number>,
) {
  if (Option.isSome(configuredPort)) {
    return {
      port: configuredPort.value,
      selectedByScan: false,
    } as const;
  }

  const net = yield* NetService.NetService;
  for (let port = DEFAULT_DESKTOP_BACKEND_PORT; port <= MAX_TCP_PORT; port += 1) {
    let availableOnEveryHost = true;

    for (const host of DESKTOP_BACKEND_PORT_PROBE_HOSTS) {
      if (!(yield* net.canListenOnHost(port, host))) {
        availableOnEveryHost = false;
        break;
      }
    }

    if (availableOnEveryHost) {
      return {
        port,
        selectedByScan: true,
      } as const;
    }
  }

  return yield* new DesktopBackendPortUnavailableError({
    startPort: DEFAULT_DESKTOP_BACKEND_PORT,
    maxPort: MAX_TCP_PORT,
    hosts: DESKTOP_BACKEND_PORT_PROBE_HOSTS,
  });
});

const handleFatalStartupError = Effect.fn("desktop.startup.handleFatalStartupError")(function* (
  stage: string,
  error: unknown,
): Effect.fn.Return<
  void,
  never,
  | DesktopShutdown.DesktopShutdown
  | DesktopState.DesktopState
  | ElectronApp.ElectronApp
  | ElectronDialog.ElectronDialog
> {
  const shutdown = yield* DesktopShutdown.DesktopShutdown;
  const state = yield* DesktopState.DesktopState;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronDialog = yield* ElectronDialog.ElectronDialog;
  const message = error instanceof Error ? error.message : String(error);
  const detail =
    error instanceof Error && typeof error.stack === "string" ? `\n${error.stack}` : "";
  yield* logStartupError("fatal startup error", {
    stage,
    message,
    ...(detail.length > 0 ? { detail } : {}),
  });
  const wasQuitting = state.isQuittingSync();
  state.setQuittingSync(true);
  if (!wasQuitting) {
    yield* electronDialog.showErrorBox(
      m(msg("Prismux failed to start")),
      `Stage: ${stage}\n${message}${detail}`,
    );
  }
  yield* shutdown.request;
  yield* electronApp.quit;
});

const fatalStartupCause = <E>(stage: string, cause: Cause.Cause<E>) =>
  handleFatalStartupError(stage, Cause.pretty(cause)).pipe(Effect.andThen(Effect.failCause(cause)));

const stopAllPoolInstances = Effect.fn("desktop.app.stopAllPoolInstances")(
  function* (): Effect.fn.Return<void, never, DesktopBackendPool.DesktopBackendPool> {
    const pool = yield* DesktopBackendPool.DesktopBackendPool;
    const instances = yield* pool.list;
    yield* Effect.forEach(
      instances,
      (instance) => instance.stop({ timeout: DesktopBackendManager.BACKEND_QUIT_STOP_TIMEOUT }),
      { concurrency: "unbounded" },
    );
  },
);

// Spawns the local backend as soon as the protocol, IPC, and legacy storage that every window needs exist.
/**
 * The server reads PRISMUX_FEATURE_FLAGS once at start, from the value cached at the last
 * discovery. When the login shell now sets different flags, restart it so they apply.
 */
const restartOnFeatureFlagChange = Effect.fn("desktop.restartOnFeatureFlagChange")(function* (
  backend: DesktopBackendManager.DesktopBackendInstance,
) {
  const state = yield* DesktopState.DesktopState;
  const shellEnvironment = yield* DesktopShellEnvironment.DesktopShellEnvironment;
  let startedWith = (yield* HostProcess.Environment).PRISMUX_FEATURE_FLAGS;
  yield* shellEnvironment.updates.pipe(
    Stream.filter((snapshot) => snapshot.discovered),
    Stream.runForEach(
      Effect.fnUntraced(function* (snapshot) {
        const flags = snapshot.environment.PRISMUX_FEATURE_FLAGS ?? undefined;
        if (flags === startedWith || (yield* Ref.get(state.quitting))) return;
        startedWith = flags;
        yield* logBootstrapInfo("restarting backend for changed PRISMUX_FEATURE_FLAGS");
        yield* backend.stop();
        yield* backend.start;
      }),
    ),
  );
});

const startLocalBackend = Effect.gen(function* () {
  const state = yield* DesktopState.DesktopState;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const prismuxDaemon = yield* PrismuxDaemonService.PrismuxDaemonService;
  yield* logBootstrapInfo("bootstrap start");

  const settings = yield* desktopSettings.get;
  const electronProtocol = yield* ElectronProtocol.ElectronProtocol;
  yield* electronProtocol.registerDesktopProtocol({
    scheme: ElectronProtocol.getDesktopScheme(environment.isDevelopment),
    ...(environment.isDevelopment
      ? { targetOrigin: Option.getOrThrow(environment.devServerUrl) }
      : { assetDirectory: environment.clientAssetsDir }),
  });
  yield* installDesktopIpcHandlers();
  yield* logBootstrapInfo("bootstrap ipc handlers registered");
  // Before any window: the preload merges these items before the app reads storage.
  yield* (yield* DesktopLegacyLocalStorage.DesktopLegacyLocalStorage).load(
    yield* (yield* DesktopAppIdentity.DesktopAppIdentity).resolveUserDataPath,
  );

  if (!settings.localEnvironmentEnabled) {
    updateSharedPrismuxTrayMobileUrl(null);
    yield* Effect.forkScoped(prismuxDaemon.start());
    yield* logBootstrapInfo("bootstrap skipping local environment (disabled in settings)");
    return false;
  }

  const primaryBackend = yield* (yield* DesktopBackendPool.DesktopBackendPool).primary;
  const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;

  if (environment.isDevelopment && Option.isNone(environment.configuredBackendPort)) {
    return yield* new DesktopDevelopmentBackendPortRequiredError();
  }

  // A backend started while another server holds this home's lock can only exit with code 78.
  if (
    !(settings.wslOnly && settings.wslBackendEnabled) &&
    !(yield* DesktopHomeOwner.awaitHomeOwnershipRelease())
  ) {
    const owner = yield* DesktopHomeOwner.readLiveHomeOwner();
    yield* logBootstrapWarning("bootstrap found another server owning the Prismux home", {
      owner: Option.getOrNull(owner),
    });
    yield* (yield* ElectronDialog.ElectronDialog).showErrorBox(
      m(msg("This Prismux home is unavailable")),
      DesktopHomeOwner.homeOwnedMessage(owner),
    );
    state.setQuittingSync(true);
    yield* (yield* ElectronApp.ElectronApp).quit;
    return false;
  }

  const backendPortSelection = yield* resolveDesktopBackendPort(environment.configuredBackendPort);
  const backendPort = backendPortSelection.port;
  yield* logBootstrapInfo(
    backendPortSelection.selectedByScan
      ? "selected backend port via sequential scan"
      : "using configured backend port",
    {
      port: backendPort,
      ...(backendPortSelection.selectedByScan ? { startPort: DEFAULT_DESKTOP_BACKEND_PORT } : {}),
    },
  );

  if (settings.serverExposureMode !== environment.defaultDesktopSettings.serverExposureMode) {
    yield* logBootstrapInfo("bootstrap restoring persisted server exposure mode", {
      mode: settings.serverExposureMode,
    });
  }
  const serverExposureState = yield* serverExposure.configureFromSettings({ port: backendPort });
  const backendConfig = yield* serverExposure.backendConfig;
  updateSharedPrismuxTrayMobileUrl(
    serverExposureState.endpointUrl ?? backendConfig.httpBaseUrl.href,
  );
  yield* logBootstrapInfo("bootstrap resolved backend endpoint", {
    baseUrl: backendConfig.httpBaseUrl.href,
  });
  if (serverExposureState.endpointUrl) {
    yield* logBootstrapInfo("bootstrap enabled network access", {
      endpointUrl: serverExposureState.endpointUrl,
    });
  } else if (
    settings.serverExposureMode === "network-accessible" &&
    serverExposureState.mode === "local-only"
  ) {
    yield* logBootstrapWarning(
      "bootstrap fell back to local-only because no advertised network host was available",
    );
  }

  if (yield* Ref.get(state.quitting)) {
    return false;
  }
  if (settings.wslOnly === true && settings.wslBackendEnabled === true) {
    yield* desktopWindow.showConnectingSplash;
  }
  yield* primaryBackend.start;
  yield* logBootstrapInfo("bootstrap backend start requested");
  const localEnvironmentAuth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
  const daemonCoreUrl = PrismuxDaemonService.normalizeCoreWebSocketUrl(
    backendConfig.httpBaseUrl.href,
  );
  const daemonCoreHttpUrl = PrismuxDaemonService.normalizeCoreHttpUrl(
    backendConfig.httpBaseUrl.href,
  );
  // Start Prismux Daemon immediately in parallel with the primary backend so wallpaper &
  // appearance endpoints become ready without blocking ~4s on primary server OAuth bootstrap.
  yield* Effect.forkScoped(
    prismuxDaemon.start({
      coreUrl: daemonCoreUrl,
      coreHttpUrl: daemonCoreHttpUrl,
    }),
  );
  // In parallel, exchange the unsigned desktop bootstrap credential for a signed session
  // access_token (also pre-warming the renderer bearer token cache) and push it to the daemon.
  yield* Effect.forkScoped(
    Effect.gen(function* () {
      const signedBearerToken = yield* localEnvironmentAuth.getBearerToken.pipe(
        Effect.timeout(DAEMON_BEARER_TOKEN_TIMEOUT),
        Effect.matchEffect({
          onFailure: (error) =>
            logBootstrapWarning(
              "bootstrap failed to obtain signed bearer token for prismux daemon; continuing without coreToken",
              {
                error: error instanceof Error ? error.message : String(error),
              },
            ).pipe(Effect.as(undefined)),
          onSuccess: (token) => {
            const trimmed = token.trim();
            return Effect.succeed(trimmed.length > 0 ? trimmed : undefined);
          },
        }),
      );
      if (signedBearerToken !== undefined && prismuxDaemon.setCoreToken !== undefined) {
        yield* prismuxDaemon.setCoreToken(signedBearerToken);
      }
    }),
  );
  yield* Effect.forkScoped(restartOnFeatureFlagChange(primaryBackend));
  return true;
}).pipe(Effect.withSpan("desktop.startLocalBackend"));

const bootstrap = Effect.fn("desktop.bootstrap")(function* (backendStarted: boolean) {
  const state = yield* DesktopState.DesktopState;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const snapShot = yield* DesktopSnapShot.DesktopSnapShot;
  const appActivation = yield* DesktopAppActivation.DesktopAppActivation;
  const settings = yield* desktopSettings.get;
  const startAppActivation = appActivation.start.pipe(
    Effect.tap(() => logBootstrapInfo("desktop app control socket ready")),
    Effect.catch((error) => logStartupError("desktop app control socket unavailable", { error })),
  );
  if (settings.localEnvironmentEnabled && (!backendStarted || (yield* Ref.get(state.quitting)))) {
    return;
  }

  // Kick off WSL reconcile as early as possible in parallel with window creation & snapshots.
  if (settings.localEnvironmentEnabled) {
    yield* Effect.forkScoped((yield* DesktopWslBackend.DesktopWslBackend).reconcile);
  }

  yield* snapShot.initialize;
  // Only the user's own login shell PATH shows every t3 a new terminal runs; a fresh install has
  // no cached one. Without it, the command is left to Settings.
  const installCli = (yield* DesktopCliCommand.DesktopCliCommand).installOnFirstLaunch;
  yield* Effect.forkScoped(
    (yield* DesktopShellEnvironment.DesktopShellEnvironment).awaitUserShellDiscovery.pipe(
      Effect.flatMap((found) =>
        found || environment.platform === "win32"
          ? installCli
          : logBootstrapInfo("skipped installing the prismux command without the shell PATH"),
      ),
    ),
  );

  if (!settings.localEnvironmentEnabled) {
    // The backend config refreshes the launcher when the local environment runs; an update may move the app.
    yield* DesktopCliShim.install;
    if (!(yield* Ref.get(state.quitting))) {
      yield* desktopWindow.createMainIfBackendReady;
    }
    // `t3 <dir>` still reaches the renderer, which opens it on this machine's connected service.
    yield* startAppActivation;
    return;
  }

  const primaryBackend = yield* (yield* DesktopBackendPool.DesktopBackendPool).primary;
  const config = yield* primaryBackend.currentConfig;
  if (
    !environment.isDevelopment &&
    Option.isSome(config) &&
    Option.isNone(config.value.preflightFailure)
  ) {
    yield* desktopWindow.ensureMain;
  }
  yield* startAppActivation;
});

const configurePrismuxSystemTray = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const desktopState = yield* DesktopState.DesktopState;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const electronApp = yield* ElectronApp.ElectronApp;
  const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
  const context = yield* Effect.context<
    | DesktopLifecycle.DesktopLifecycleRuntimeServices
    | DesktopState.DesktopState
    | DesktopWindow.DesktopWindow
    | ElectronApp.ElectronApp
  >();
  const runPromise = Effect.runPromiseWith(context);

  const openMainWindow = () => {
    void runPromise(
      Effect.gen(function* () {
        if (yield* Ref.get(desktopState.quitting)) return;
        yield* desktopWindow.revealOrCreateMain;
      }).pipe(Effect.ignoreCause),
    );
  };

  const sendTrayActionToWindow = (
    window: Electron.BrowserWindow,
    payload: PrismuxTrayActionPayload,
  ) =>
    Effect.sync(() => {
      if (window.isDestroyed()) return;
      try {
        window.webContents.send(IpcChannels.PRISMUX_TRAY_ACTION_CHANNEL, payload);
      } catch {
        // Ignore send failures if window closed before delivery.
      }
    });

  const dispatchTrayAction = (action: PrismuxTrayAction) => {
    void runPromise(
      Effect.gen(function* () {
        if (yield* Ref.get(desktopState.quitting)) return;
        const window = yield* desktopWindow.revealOrCreateMain;
        if (window.isDestroyed()) return;
        const payload: PrismuxTrayActionPayload = { action };
        if (window.webContents.isLoadingMainFrame()) {
          queuePendingPrismuxTrayAction(payload);
          window.webContents.once("did-finish-load", () => {
            void runPromise(
              Effect.sleep("300 millis").pipe(
                Effect.andThen(
                  Effect.gen(function* () {
                    const pending = takePendingPrismuxTrayAction();
                    if (pending !== null) {
                      yield* sendTrayActionToWindow(window, pending);
                    }
                  }),
                ),
                Effect.ignoreCause,
              ),
            );
          });
          return;
        }
        yield* sendTrayActionToWindow(window, payload);
      }).pipe(Effect.ignoreCause),
    );
  };

  const copyText = (text: string) => {
    try {
      const result = Electron.clipboard?.writeText(text) as unknown;
      if (
        result !== null &&
        typeof result === "object" &&
        "catch" in result &&
        typeof (result as Promise<unknown>).catch === "function"
      ) {
        void (result as Promise<unknown>).catch(() => undefined);
      }
    } catch {
      // Never crash main process on clipboard failure.
    }
  };

  const relaunchApp = () => {
    void runPromise(lifecycle.relaunch("tray requested restart").pipe(Effect.ignoreCause));
  };

  DesktopWindow.setMainWindowRelaunchHandler(() => {
    void runPromise(lifecycle.relaunch("user requested restart").pipe(Effect.ignoreCause));
  });

  const quitApp = () => {
    desktopState.setQuittingSync(true);
    void runPromise(electronApp.quit.pipe(Effect.ignoreCause));
  };

  const iconCandidatePaths = resolvePrismuxTrayIconCandidatePaths({
    platform: environment.platform,
    ...(typeof environment.rootDir === "string" ? { rootDir: environment.rootDir } : {}),
    ...(typeof environment.resolveResourcePathCandidates === "function"
      ? { resolveResourcePathCandidates: environment.resolveResourcePathCandidates }
      : {}),
  });

  yield* Effect.sync(() => {
    try {
      initSharedPrismuxTrayController({
        platform: environment.platform,
        iconCandidatePaths,
        actions: {
          openMainWindow,
          dispatchTrayAction,
          copyText,
          relaunchApp,
          quitApp,
        },
      });
    } catch {
      // Never block desktop startup in headless or tray-less environments.
    }
  });
}).pipe(Effect.withSpan("desktop.prismux.tray"));

const startup = Effect.gen(function* () {
  const appIdentity = yield* DesktopAppIdentity.DesktopAppIdentity;
  const applicationMenu = yield* DesktopApplicationMenu.DesktopApplicationMenu;
  const electronApp = yield* ElectronApp.ElectronApp;
  const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
  const linuxUrlHandler = yield* DesktopLinuxUrlHandler.DesktopLinuxUrlHandler;
  const appLinks = yield* DesktopAppLinks.DesktopAppLinks;
  const shellEnvironment = yield* DesktopShellEnvironment.DesktopShellEnvironment;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
  const preReadyElectronOptions = yield* DesktopPreReadyPlatform.DesktopPreReadyElectronOptions;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const previewPasskeys = yield* PreviewPasskeys.PreviewPasskeys;

  yield* shellEnvironment.installIntoProcess;
  const hasCommandLinePasswordStore =
    preReadyElectronOptions.linuxPasswordStoreCommandLine !== null;
  const linuxElectronOptions =
    environment.platform === "linux" && !hasCommandLinePasswordStore
      ? DesktopPreReadyPlatform.resolveEarlyLinuxElectronOptionsFromProcess(
          yield* HostProcess.HomeDirectory,
        )
      : preReadyElectronOptions.linux;
  if (linuxElectronOptions !== null && !hasCommandLinePasswordStore) {
    if (
      linuxElectronOptions.passwordStore !== null ||
      preReadyElectronOptions.linux?.passwordStore !== null
    ) {
      yield* electronApp.removeCommandLineSwitch("password-store");
    }
    if (linuxElectronOptions.passwordStore !== null) {
      yield* electronApp.appendCommandLineSwitch(
        "password-store",
        linuxElectronOptions.passwordStore,
      );
    }
  }
  const userDataPath = yield* appIdentity.resolveUserDataPath;
  yield* electronApp.setPath("userData", userDataPath);
  yield* logStartupInfo("runtime logging configured", { logDir: environment.logDir });
  yield* desktopSettings.load;
  // Pre-warm the synchronous in-memory client settings cache so main-window close policy reads synchronously.
  yield* clientSettings.get.pipe(Effect.ignore);

  if (linuxElectronOptions !== null) {
    const xdgDesktop = yield* LinuxDesktopSessionConfig;
    yield* logStartupInfo("linux password store configured", {
      passwordStore: hasCommandLinePasswordStore
        ? "command-line"
        : (linuxElectronOptions.passwordStore ?? "electron-default"),
      xdgCurrentDesktop: Option.getOrNull(xdgDesktop.current),
      xdgSessionDesktop: Option.getOrNull(xdgDesktop.session),
    });
  }

  yield* appIdentity.configure;
  yield* lifecycle.register;
  yield* appLinks.configure;

  yield* electronApp.whenReady.pipe(
    Effect.withSpan("desktop.electron.whenReady"),
    Effect.catchCause((cause) => fatalStartupCause("whenReady", cause)),
  );
  yield* logStartupInfo("app ready");
  if (environment.platform === "linux") {
    const selectedBackend = yield* safeStorage.selectedStorageBackend;
    yield* logStartupInfo("safe storage ready", {
      backend: Option.getOrElse(selectedBackend, () => "unknown"),
    });
  }
  yield* appIdentity.configure;
  yield* DesktopStartupRecovery.listen;
  const backendStarted = yield* startLocalBackend.pipe(
    Effect.catchCause((cause) => fatalStartupCause("bootstrap", cause)),
  );
  yield* previewPasskeys.configure;
  yield* applicationMenu.configure;
  yield* configurePrismuxSystemTray;
  // Portal identity is prepared pre-ready; MIME helpers must not gate the backend or window.
  yield* linuxUrlHandler.register.pipe(Effect.forkScoped);
  yield* bootstrap(backendStarted).pipe(
    Effect.catchCause((cause) => fatalStartupCause("bootstrap", cause)),
  );
}).pipe(Effect.withSpan("desktop.startup"));

const scopedProgram = Effect.scoped(
  Effect.gen(function* () {
    const runId = yield* makeDesktopRunId;
    yield* Effect.annotateLogsScoped({ scope: "desktop", runId });
    yield* Effect.annotateCurrentSpan({ scope: "desktop", runId });

    const shutdown = yield* DesktopShutdown.DesktopShutdown;
    const rendererHistory = yield* DesktopRendererHistory.DesktopRendererHistory;
    const prismuxDaemon = yield* PrismuxDaemonService.PrismuxDaemonService;

    yield* Effect.addFinalizer(() =>
      // Quit can outrun layer finalizers; stop pooled backends here so they receive SIGTERM before OS teardown.
      stopAllPoolInstances().pipe(
        Effect.ensuring(Effect.sync(() => destroySharedPrismuxTrayController())),
        Effect.ensuring(prismuxDaemon.stop),
        Effect.ensuring(rendererHistory.shutdown),
        Effect.ensuring(shutdown.markComplete),
        Effect.withSpan("desktop.app.shutdown"),
      ),
    );

    yield* startup;
    yield* shutdown.awaitRequest;
  }),
);

export const program = scopedProgram.pipe(Effect.withSpan("desktop.app"));
