import { describe, expect, it, vi } from "vite-plus/test";

import { fakeTimers, render } from "../../../test/render";
import { PrismuxAutoUpdateHost } from "./PrismuxAutoUpdateHost";
import { prismuxUpdateNotifierStore } from "./updateNotifierStore";

function updaterStoreScope(): Disposable {
  prismuxUpdateNotifierStore.dismissAllForReset();
  prismuxUpdateNotifierStore.setAutoCheckEnabled(true);
  return {
    [Symbol.dispose]() {
      prismuxUpdateNotifierStore.dismissAllForReset();
      vi.restoreAllMocks();
    },
  };
}

describe("PrismuxAutoUpdateHost 4s startup timer stability (#da9b6ff8)", () => {
  it("fires the 4s fallback silent update check strictly once without resetting on intermediate store updates", async () => {
    using _timers = fakeTimers();
    using _storeScope = updaterStoreScope();

    const checkForUpdates = vi.fn().mockResolvedValue({
      ok: true,
      hasUpdate: false,
      currentVersion: "0.2.8-rc.3",
      latestVersion: "0.2.8-rc.3",
      channel: "prerelease",
    });
    const fetchUpdaterStatus = vi.fn().mockResolvedValue({
      currentVersion: "0.2.8-rc.3",
      portableMode: false,
      policy: {
        routePreference: "auto",
        channel: "prerelease",
        includePrerelease: true,
        customGhProxyPrefix: "",
        pluginRegistryOverride: "auto",
        timeoutMs: 15_000,
        autoCheckEnabled: true,
      },
      checking: false,
      downloading: false,
      installState: "idle",
      progress: null,
      downloadedFilePath: null,
      downloadedSha256: null,
      lastCheck: null,
      lastProbe: null,
      lastError: null,
    });
    const subscribeUpdaterEvents = vi.fn().mockReturnValue(() => {});
    const updateUpdaterPolicy = vi.fn().mockResolvedValue({ ok: true });

    await using _screen = await render(
      <PrismuxAutoUpdateHost
        daemonReadyOverride
        daemonOverride={{
          checkForUpdates,
          fetchUpdaterStatus,
          subscribeUpdaterEvents,
          updateUpdaterPolicy,
        }}
      />,
    );

    // Trigger 3 store mutations spaced 1s apart before the 4s mark.
    // Without useStableCallback, each re-render would reset the 4s startup timer indefinitely.
    for (let step = 1; step <= 3; step += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
      prismuxUpdateNotifierStore.applySseEvent(
        {
          event: "status",
          data: {
            installState: "idle",
            lastError: step === 2 ? "transient-heartbeat" : null,
          },
          rawData: "",
          receivedAt: step * 1_000,
        },
        "0.2.8-rc.3",
      );
      expect(checkForUpdates).toHaveBeenCalledTimes(0);
    }

    // At 3.9s: still waiting for the original 4s timer.
    await vi.advanceTimersByTimeAsync(900);
    expect(checkForUpdates).toHaveBeenCalledTimes(0);

    // Crossing 4.0s triggers the silent check strictly once on schedule.
    await vi.advanceTimersByTimeAsync(200);
    expect(checkForUpdates).toHaveBeenCalledTimes(1);

    // Extra ticks do not re-fire the one-shot startup timer.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(checkForUpdates).toHaveBeenCalledTimes(1);
  });
});
