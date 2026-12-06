import {
  createWallpaperStore,
  ImageCrossfadeStage,
  OCCLUSION_HYSTERESIS_MS,
  WallpaperStage,
  WebWallGLStageCanvas,
  WebWallpaperStage,
  type WallpaperItem,
} from "@prismux/wallpaper";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../test/render";
import { prismuxDaemonClient } from "./daemonClient";
import { PrismuxRuntimeProvider, usePrismuxRuntime } from "./PrismuxRuntimeProvider";
import { PrismuxWallpaperBackdrop } from "./PrismuxWallpaperBridge";

function makeVideoWallpaper(
  id: string,
  mediaUrl: string,
  poster: string | null = null,
): WallpaperItem {
  return {
    id,
    title: `Video ${id}`,
    type: "video",
    source: "steam",
    previewUrl: poster,
    mediaUrl,
    filePath: null,
    width: 1920,
    height: 1080,
    orientation: "landscape",
    contentRating: "everyone",
  };
}

describe("Wallpaper render loss & recovery regression guards (browser)", () => {
  it("recovers video playback from readyState=0, already-buffered readyState>=2, and ended-loop without sticking at opacity 0", async () => {
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (
      this: HTMLMediaElement,
    ) {
      Object.defineProperty(this, "paused", { value: false, configurable: true });
      return Promise.resolve();
    });
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (
      this: HTMLMediaElement,
    ) {
      Object.defineProperty(this, "paused", { value: true, configurable: true });
    });
    const loadSpy = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});

    const store = createWallpaperStore({
      includeBuiltins: false,
      wallpapers: [
        makeVideoWallpaper("vid-1", "http://127.0.0.1:47910/v1/wallpapers/media/vid-1?token=t1"),
      ],
      settings: {
        selectedId: "vid-1",
        playing: true,
        videoAudioEnabled: false,
      },
    });

    try {
      await using screen = await render(<WallpaperStage store={store} occluded={true} />, {
        router: false,
      });

      const video = screen.container.querySelector("video")!;
      const layer = screen.container.querySelector<HTMLElement>(".pmx-wp-stage__video-layer")!;
      expect(video).not.toBeNull();
      expect(video.muted).toBe(true);
      expect(video.volume).toBe(0);

      // 1. Start occluded with readyState=0, then un-occlude -> triggers load() + play()
      Object.defineProperty(video, "readyState", { value: 0, configurable: true });
      Object.defineProperty(video, "networkState", { value: 0, configurable: true });
      Object.defineProperty(video, "paused", { value: true, configurable: true });
      loadSpy.mockClear();
      playSpy.mockClear();

      await screen.rerender(<WallpaperStage store={store} occluded={false} />);
      expect(loadSpy).toHaveBeenCalledTimes(1);
      expect(playSpy).toHaveBeenCalledTimes(1);
      expect(video.muted).toBe(true);
      expect(video.volume).toBe(0);

      // 2. Simulate Chromium delivering cached frame (readyState=4) without firing loadeddata again,
      // then waking on window focus -> layer immediately becomes visible (opacity: 1) and plays.
      Object.defineProperty(video, "readyState", { value: 4, configurable: true });
      Object.defineProperty(video, "networkState", { value: 1, configurable: true });
      Object.defineProperty(video, "paused", { value: true, configurable: true });
      playSpy.mockClear();

      await act(() => {
        window.dispatchEvent(new Event("focus"));
      });
      await vi.waitFor(() => {
        expect(layer.style.opacity).toBe("1");
        expect(playSpy).toHaveBeenCalled();
      });

      // 3. Simulate ended state while loop=true -> restarts playback on wake
      Object.defineProperty(video, "ended", { value: true, configurable: true });
      Object.defineProperty(video, "paused", { value: true, configurable: true });
      playSpy.mockClear();
      await act(() => {
        video.dispatchEvent(new Event("ended"));
      });
      expect(playSpy).toHaveBeenCalledTimes(1);
    } finally {
      store.dispose();
      playSpy.mockRestore();
      pauseSpy.mockRestore();
      loadSpy.mockRestore();
    }
  });

  it("retries video media errors with bounded backoff and fresh resolved URL (token rotation) instead of permanent black screen", async () => {
    using _timers = fakeTimers();
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const loadSpy = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});

    const oldUrl = "http://127.0.0.1:47910/v1/wallpapers/media/vid-err?token=old-tok";
    const freshUrl = "http://127.0.0.1:47910/v1/wallpapers/media/vid-err?token=fresh-tok";
    const refreshMock = vi.fn(async () => freshUrl);

    const store = createWallpaperStore({
      includeBuiltins: false,
      wallpapers: [makeVideoWallpaper("vid-err", oldUrl)],
      settings: { selectedId: "vid-err", playing: true, videoAudioEnabled: false },
    });

    try {
      await using screen = await render(
        <WallpaperStage store={store} onRequestMediaRefresh={refreshMock} />,
        { router: false },
      );
      const video = screen.container.querySelector("video")!;
      const layer = screen.container.querySelector<HTMLElement>(".pmx-wp-stage__video-layer")!;
      expect(video.getAttribute("src")).toBe(oldUrl);

      // Trigger media error (simulating daemon restart / 401 token rotation)
      Object.defineProperty(video, "readyState", { value: 0, configurable: true });
      Object.defineProperty(video, "error", {
        value: { code: 2, message: "HTTP 401" },
        configurable: true,
      });
      await act(() => {
        video.dispatchEvent(new Event("error"));
      });
      expect(store.getSnapshot().videoError).toContain("网络或鉴权异常");
      expect(layer.style.opacity).toBe("0");

      // Advance past first backoff delay (1800ms): refresh hook fetches fresh URL, reloads, plays
      loadSpy.mockClear();
      playSpy.mockClear();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1900);
      });
      expect(refreshMock).toHaveBeenCalledTimes(1);
      expect(video.getAttribute("src")).toBe(freshUrl);
      expect(loadSpy).toHaveBeenCalled();
      expect(playSpy).toHaveBeenCalled();
      expect(video.muted).toBe(true);
      expect(video.volume).toBe(0);

      // Fresh stream succeeds -> error clears and video fades back to opacity 1
      Object.defineProperty(video, "error", { value: null, configurable: true });
      Object.defineProperty(video, "readyState", { value: 4, configurable: true });
      await act(() => {
        video.dispatchEvent(new Event("canplay"));
      });
      expect(store.getSnapshot().videoError).toBeNull();
      expect(layer.style.opacity).toBe("1");
    } finally {
      store.dispose();
      playSpy.mockRestore();
      pauseSpy.mockRestore();
      loadSpy.mockRestore();
    }
  });

  it("self-heals stale occluded=true on live focus/input wake while strictly honoring initial occlusion and user manual pause", async () => {
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

    const store = createWallpaperStore({
      includeBuiltins: false,
      wallpapers: [
        makeVideoWallpaper("vid-occ", "http://127.0.0.1:47910/v1/wallpapers/media/vid-occ"),
      ],
      settings: { selectedId: "vid-occ", playing: true },
    });

    try {
      const syncOcclusion = vi.fn(async () => false);
      await using screen = await render(
        <WallpaperStage store={store} occluded={true} onRequestOcclusionSync={syncOcclusion} />,
        { router: false },
      );

      const stage = screen.container.querySelector<HTMLElement>('[data-pmx-wallpaper-stage="1"]')!;
      // Initial explicit occluded=true is honored immediately (0 FPS redline)
      expect(stage.dataset.pmxWallpaperOccluded).toBe("1");
      expect(stage.dataset.pmxWallpaperPaused).toBe("1");

      // Subsequent live focus while document is visible verifies with host and self-heals
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
        await Promise.resolve();
      });
      await vi.waitFor(() => {
        expect(syncOcclusion).toHaveBeenCalled();
        expect(stage.dataset.pmxWallpaperOccluded).toBe("0");
        expect(stage.dataset.pmxWallpaperPaused).toBe("0");
      });

      // User manual pause must NEVER be overridden by wake events
      await act(() => {
        store.setPlaying(false);
      });
      expect(stage.dataset.pmxWallpaperPaused).toBe("1");
      await act(() => {
        window.dispatchEvent(new Event("focus"));
        window.dispatchEvent(new Event("pointerdown"));
      });
      expect(stage.dataset.pmxWallpaperPaused).toBe("1");
    } finally {
      store.dispose();
      playSpy.mockRestore();
      pauseSpy.mockRestore();
    }
  });

  it("keeps live VideoStage mounted across transient inventory refresh errors and auto-hydrates missing selectedId in PrismuxWallpaperBackdrop", async () => {
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const loadSpy = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});

    const item = makeVideoWallpaper(
      "vid-keep",
      "http://127.0.0.1:47910/v1/wallpapers/media/vid-keep",
    );
    const store = createWallpaperStore({
      includeBuiltins: false,
      wallpapers: [item],
      settings: { selectedId: "vid-keep", playing: true },
    });

    try {
      await using screen = await render(<WallpaperStage store={store} />, { router: false });
      const initialVideo = screen.container.querySelector("video")!;
      expect(initialVideo).not.toBeNull();

      // Failing refresh returns empty list + error -> must NOT unmount or replace the active <video> node
      await act(async () => {
        await store.refreshLibrary(
          {
            listWallpapers: async () => ({
              wallpapers: [],
              steamRoots: [],
              customDir: "",
              error: "daemon temporarily offline",
            }),
          },
          true,
        );
      });
      expect(screen.container.querySelector('[data-pmx-wallpaper-id="vid-keep"]')).not.toBeNull();
      expect(screen.container.querySelector("video")).toBe(initialVideo);
    } finally {
      store.dispose();
    }

    // PrismuxWallpaperBackdrop auto-hydrates when selectedId exists before catalog loads
    let listCalls = 0;
    const connSpy = vi.spyOn(prismuxDaemonClient, "getConnectionInfo").mockResolvedValue({
      ready: true,
      baseUrl: "http://127.0.0.1:47910",
      token: "tok-auto",
    });
    const appearanceSpy = vi.spyOn(prismuxDaemonClient, "getAppearance").mockResolvedValue({
      wallpaper: { selectedId: "vid-auto", playing: true },
    });
    const invSpy = vi
      .spyOn(prismuxDaemonClient, "getWallpaperInventory")
      .mockImplementation(async () => {
        listCalls += 1;
        // First call fails transiently (simulating daemon warming up); subsequent wake retry succeeds
        if (listCalls === 1) {
          throw new Error("warming up");
        }
        return {
          schemaVersion: 1,
          scannedAt: Date.now(),
          customWallpaperDir: "/custom",
          customDirs: [],
          steamRootOverride: "",
          steamRoots: [],
          workshopDirs: [],
          totalCount: 1,
          items: [
            {
              id: "vid-auto",
              title: "Auto Hydrated Video",
              type: "video",
              source: "custom",
              previewUrl: null,
              mediaUrl: "/v1/wallpapers/media/vid-auto",
              filePath: null,
              width: 1920,
              height: 1080,
              orientation: "landscape",
              contentRating: "everyone",
            },
          ],
        };
      });
    const fontsSpy = vi
      .spyOn(prismuxDaemonClient, "getSystemFonts")
      .mockResolvedValue({ fonts: [] });
    const chiefSpy = vi.spyOn(prismuxDaemonClient, "getChief").mockRejectedValue(new Error("skip"));
    const updaterSpy = vi
      .spyOn(prismuxDaemonClient, "fetchUpdaterStatus")
      .mockRejectedValue(new Error("skip"));
    const sseSpy = vi
      .spyOn(prismuxDaemonClient, "subscribeUpdaterEvents")
      .mockReturnValue(() => {});

    const capturedStores: Array<ReturnType<typeof usePrismuxRuntime>["wallpaperStore"]> = [];
    function Capture() {
      capturedStores.push(usePrismuxRuntime().wallpaperStore);
      return null;
    }

    try {
      await using screen = await render(
        <PrismuxRuntimeProvider>
          <Capture />
          <PrismuxWallpaperBackdrop />
        </PrismuxRuntimeProvider>,
        { router: false },
      );

      await vi.waitFor(() => {
        expect(capturedStores.at(-1)?.getSnapshot().settings.selectedId).toBe("vid-auto");
      });

      // Trigger wake retry so backdrop auto-hydrates the missing selectedId
      await act(() => {
        window.dispatchEvent(new Event("focus"));
      });

      await vi.waitFor(
        () => {
          expect(
            screen.container.querySelector('[data-pmx-wallpaper-id="vid-auto"]'),
          ).not.toBeNull();
        },
        { timeout: 3000 },
      );
    } finally {
      connSpy.mockRestore();
      appearanceSpy.mockRestore();
      invSpy.mockRestore();
      fontsSpy.mockRestore();
      chiefSpy.mockRestore();
      updaterSpy.mockRestore();
      sseSpy.mockRestore();
      playSpy.mockRestore();
      pauseSpy.mockRestore();
      loadSpy.mockRestore();
    }
  });

  it("recovers ImageCrossfadeStage from transient image errors and re-syncs WebWallpaperStage on focus wake", async () => {
    using _timers = fakeTimers();
    const brokenUrl = "http://127.0.0.1:1/broken-wallpaper.png";
    const recoveredSvg =
      "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16'/>";
    const refreshImg = vi.fn(async () => recoveredSvg);

    await using imgScreen = await render(
      <ImageCrossfadeStage
        src={brokenUrl}
        paused={false}
        showAmbient={false}
        mediaStyle={{ objectFit: "cover" }}
        transitionMs={0}
        onRequestMediaRefresh={refreshImg}
      />,
      { router: false },
    );

    const firstImg = imgScreen.container.querySelector<HTMLImageElement>(
      '[data-pmx-wp-slot="current"]',
    )!;
    await act(() => {
      firstImg.dispatchEvent(new Event("error"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1900);
    });

    expect(refreshImg).toHaveBeenCalledTimes(1);
    const recoveredImg = imgScreen.container.querySelector<HTMLImageElement>(
      '[data-pmx-wp-slot="current"]',
    )!;
    expect(recoveredImg.getAttribute("src")).toBe(recoveredSvg);

    // WebWallpaperStage re-dispatches muted runtime state on window focus wake
    await using webScreen = await render(
      <WebWallpaperStage
        src="about:blank"
        userProps={[]}
        paused={false}
        fpsLimit={30}
        muted={true}
        volume={0.5}
        objectFit="cover"
        mediaStyle={{ width: "100%", height: "100%" }}
      />,
      { router: false },
    );
    const iframe = webScreen.container.querySelector("iframe")!;
    const posted: unknown[] = [];
    Object.defineProperty(iframe, "contentWindow", {
      value: {
        postMessage: (msg: unknown) => posted.push(msg),
      },
      configurable: true,
    });
    posted.length = 0;

    await act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(posted).toContainEqual({
      type: "prismuxWallpaperAudio",
      muted: true,
      volume: 0,
    });
    expect(posted).toContainEqual(
      expect.objectContaining({
        type: "wallpaperPropertyListener",
        applyGeneralProperties: { fps: 30, paused: false },
      }),
    );
  });

  it("guards PrismuxRuntimeProvider against stale cold-boot getWindowOcclusion and late getAppearance selectedId races", async () => {
    let resolveOcclusion!: (value: { occluded: boolean }) => void;
    const occlusionPromise = new Promise<{ occluded: boolean }>((resolve) => {
      resolveOcclusion = resolve;
    });
    let occlusionListener: ((payload: { occluded: boolean }) => void) | null = null;

    let resolveAppearance!: (value: Record<string, unknown>) => void;
    const appearancePromise = new Promise<Record<string, unknown>>((resolve) => {
      resolveAppearance = resolve;
    });

    const prevDesktopBridge = window.desktopBridge;
    const mockPrismuxBridge = {
      getWindowOcclusion: () => occlusionPromise,
      onWindowOcclusionChange: (cb: (payload: { occluded: boolean }) => void) => {
        occlusionListener = cb;
        return () => {
          occlusionListener = null;
        };
      },
    };
    Object.defineProperty(window, "desktopBridge", {
      value: {
        ...prevDesktopBridge,
        prismux: {
          ...prevDesktopBridge?.prismux,
          ...mockPrismuxBridge,
        },
      },
      configurable: true,
    });

    const connSpy = vi.spyOn(prismuxDaemonClient, "getConnectionInfo").mockResolvedValue({
      ready: true,
      baseUrl: "http://127.0.0.1:47910",
      token: "tok-race",
    });
    const appearanceSpy = vi
      .spyOn(prismuxDaemonClient, "getAppearance")
      .mockReturnValue(appearancePromise);
    const saveSpy = vi.spyOn(prismuxDaemonClient, "saveAppearance").mockResolvedValue({} as never);
    const invSpy = vi.spyOn(prismuxDaemonClient, "getWallpaperInventory").mockResolvedValue({
      schemaVersion: 1,
      scannedAt: Date.now(),
      customWallpaperDir: "/custom",
      customDirs: [],
      steamRootOverride: "",
      steamRoots: [],
      workshopDirs: [],
      totalCount: 0,
      items: [],
    });
    const fontsSpy = vi
      .spyOn(prismuxDaemonClient, "getSystemFonts")
      .mockResolvedValue({ fonts: [] });
    const chiefSpy = vi.spyOn(prismuxDaemonClient, "getChief").mockRejectedValue(new Error("skip"));
    const updaterSpy = vi
      .spyOn(prismuxDaemonClient, "fetchUpdaterStatus")
      .mockRejectedValue(new Error("skip"));
    const sseSpy = vi
      .spyOn(prismuxDaemonClient, "subscribeUpdaterEvents")
      .mockReturnValue(() => {});

    const capturedRuntimes: Array<ReturnType<typeof usePrismuxRuntime>> = [];
    function Probe() {
      capturedRuntimes.push(usePrismuxRuntime());
      return null;
    }

    try {
      await using _screen = await render(
        <PrismuxRuntimeProvider>
          <Probe />
        </PrismuxRuntimeProvider>,
        { router: false },
      );

      expect(capturedRuntimes.at(-1)).toBeDefined();
      expect(occlusionListener).not.toBeNull();

      // 1. Live occlusion event arrives ({ occluded: false }) BEFORE slow cold-boot getWindowOcclusion resolves ({ occluded: true })
      await act(() => {
        occlusionListener?.({ occluded: false });
      });
      await act(async () => {
        resolveOcclusion({ occluded: true });
        await Promise.resolve();
      });
      expect(capturedRuntimes.at(-1)!.occluded).toBe(false);
      expect(capturedRuntimes.at(-1)!.wallpaperStore.getSnapshot().occluded).toBe(false);

      // 2. User picks a wallpaper locally BEFORE slow initial getAppearance() resolves with a stale selectedId
      await act(() => {
        capturedRuntimes.at(-1)!.wallpaperStore.updateSettings({ selectedId: "user-picked-wp" });
      });
      expect(capturedRuntimes.at(-1)!.wallpaperStore.getSnapshot().settings.selectedId).toBe(
        "user-picked-wp",
      );

      await act(async () => {
        resolveAppearance({
          wallpaper: { selectedId: "stale-daemon-wp", playing: true },
        });
        await Promise.resolve();
      });

      await vi.waitFor(() => {
        expect(capturedRuntimes.at(-1)!.wallpaperStore.getSnapshot().settings.selectedId).toBe(
          "user-picked-wp",
        );
      });
    } finally {
      Object.defineProperty(window, "desktopBridge", {
        value: prevDesktopBridge,
        configurable: true,
      });
      connSpy.mockRestore();
      appearanceSpy.mockRestore();
      saveSpy.mockRestore();
      invSpy.mockRestore();
      fontsSpy.mockRestore();
      chiefSpy.mockRestore();
      updaterSpy.mockRestore();
      sseSpy.mockRestore();
    }
  });

  it("keeps video, image, and web/scene iframe mounted with zero load/blank flash across transient token/_r URL refreshes", async () => {
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (
      this: HTMLMediaElement,
    ) {
      Object.defineProperty(this, "paused", { value: false, configurable: true });
      return Promise.resolve();
    });
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (
      this: HTMLMediaElement,
    ) {
      Object.defineProperty(this, "paused", { value: true, configurable: true });
    });
    const loadSpy = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});

    const videoStore = createWallpaperStore({
      includeBuiltins: false,
      wallpapers: [
        makeVideoWallpaper(
          "vid-tok",
          "http://127.0.0.1:47910/v1/wallpapers/media/vid-tok?token=t1",
        ),
      ],
      settings: { selectedId: "vid-tok", playing: true, videoAudioEnabled: false },
    });

    try {
      // 1. VideoStage: token + _r query refresh keeps same <video>, zero load(), opacity stays 1
      await using vidScreen = await render(<WallpaperStage store={videoStore} />, {
        router: false,
      });
      const initialVideo = vidScreen.container.querySelector("video")!;
      const layer = vidScreen.container.querySelector<HTMLElement>(".pmx-wp-stage__video-layer")!;
      Object.defineProperty(initialVideo, "readyState", { value: 4, configurable: true });
      await act(() => {
        initialVideo.dispatchEvent(new Event("canplay"));
      });
      expect(layer.style.opacity).toBe("1");

      loadSpy.mockClear();
      pauseSpy.mockClear();

      await act(() => {
        videoStore.setWallpapers([
          makeVideoWallpaper(
            "vid-tok",
            "http://127.0.0.1:47910/v1/wallpapers/media/vid-tok?token=t2&_r=42",
          ),
        ]);
      });

      expect(vidScreen.container.querySelector("video")).toBe(initialVideo);
      expect(loadSpy).not.toHaveBeenCalled();
      expect(pauseSpy).not.toHaveBeenCalled();
      expect(layer.style.opacity).toBe("1");

      // 2. ImageCrossfadeStage: token/_r refresh keeps same <img> node without unmounting or crossfade flash
      const svg1 = "http://127.0.0.1:47910/v1/wallpapers/media/img-tok?token=t1";
      const svg2 = "http://127.0.0.1:47910/v1/wallpapers/media/img-tok?token=t2&_r=99";
      await using imgScreen = await render(
        <ImageCrossfadeStage
          src={svg1}
          paused={false}
          showAmbient={false}
          mediaStyle={{ objectFit: "cover" }}
          transitionMs={300}
        />,
        { router: false },
      );
      const initialImg = imgScreen.container.querySelector<HTMLImageElement>(
        '[data-pmx-wp-slot="current"]',
      )!;
      await act(() => {
        initialImg.dispatchEvent(new Event("load"));
      });
      await imgScreen.rerender(
        <ImageCrossfadeStage
          src={svg2}
          paused={false}
          showAmbient={false}
          mediaStyle={{ objectFit: "cover" }}
          transitionMs={300}
        />,
      );
      expect(
        imgScreen.container.querySelector<HTMLImageElement>('[data-pmx-wp-slot="current"]'),
      ).toBe(initialImg);
      expect(imgScreen.container.querySelector('[data-pmx-wp-slot="previous"]')).toBeNull();

      // 3. WebWallpaperStage: path-token rotation does NOT blank iframe to about:blank or remount it
      await using webScreen = await render(
        <WebWallpaperStage
          src="http://127.0.0.1:47910/v1/wallpapers/web-t/tok-v1/3650874083/index.html"
          userProps={[]}
          paused={false}
          fpsLimit={30}
          muted={true}
          volume={0}
          objectFit="cover"
          mediaStyle={{ width: "100%", height: "100%" }}
        />,
        { router: false },
      );
      const initialIframe = webScreen.container.querySelector("iframe")!;
      const posted: unknown[] = [];
      Object.defineProperty(initialIframe, "contentWindow", {
        value: { postMessage: (msg: unknown) => posted.push(msg) },
        configurable: true,
      });

      await webScreen.rerender(
        <WebWallpaperStage
          src="http://127.0.0.1:47910/v1/wallpapers/web-t/tok-v2/3650874083/index.html?_r=7"
          userProps={[]}
          paused={false}
          fpsLimit={30}
          muted={true}
          volume={0}
          objectFit="cover"
          mediaStyle={{ width: "100%", height: "100%" }}
        />,
      );
      expect(webScreen.container.querySelector("iframe")).toBe(initialIframe);
      expect(initialIframe.getAttribute("src")).toBe(
        "http://127.0.0.1:47910/v1/wallpapers/web-t/tok-v1/3650874083/index.html",
      );
      expect(posted).toContainEqual(
        expect.objectContaining({
          type: "prismuxWallpaperTokenRefresh",
          canonicalSrc: "http://127.0.0.1:47910/v1/wallpapers/web/3650874083/index.html",
        }),
      );
    } finally {
      videoStore.dispose();
      playSpy.mockRestore();
      pauseSpy.mockRestore();
      loadSpy.mockRestore();
    }
  });

  it("filters 150ms transient occluded jitter with 250ms hysteresis while resuming at 0ms without video.load()", async () => {
    using _timers = fakeTimers();
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (
      this: HTMLMediaElement,
    ) {
      Object.defineProperty(this, "paused", { value: false, configurable: true });
      return Promise.resolve();
    });
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (
      this: HTMLMediaElement,
    ) {
      Object.defineProperty(this, "paused", { value: true, configurable: true });
    });
    const loadSpy = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});

    const store = createWallpaperStore({
      includeBuiltins: false,
      wallpapers: [
        makeVideoWallpaper("vid-hyst", "http://127.0.0.1:47910/v1/wallpapers/media/vid-hyst"),
      ],
      settings: { selectedId: "vid-hyst", playing: true },
    });

    try {
      await using screen = await render(<WallpaperStage store={store} occluded={false} />, {
        router: false,
      });
      const stage = screen.container.querySelector<HTMLElement>('[data-pmx-wallpaper-stage="1"]')!;
      const video = screen.container.querySelector("video")!;
      Object.defineProperty(video, "error", { value: null, configurable: true });
      Object.defineProperty(video, "readyState", { value: 4, configurable: true });
      Object.defineProperty(video, "networkState", { value: 1, configurable: true });
      await act(() => {
        video.dispatchEvent(new Event("canplay"));
      });
      pauseSpy.mockClear();
      loadSpy.mockClear();

      // 1. Transient 150ms false -> true -> false jitter: MUST NOT pause or reload!
      await screen.rerender(<WallpaperStage store={store} occluded={true} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(stage.dataset.pmxWallpaperOccluded).toBe("0");
      expect(stage.dataset.pmxWallpaperPaused).toBe("0");
      expect(pauseSpy).not.toHaveBeenCalled();

      await screen.rerender(<WallpaperStage store={store} occluded={false} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(OCCLUSION_HYSTERESIS_MS + 50);
      });
      expect(stage.dataset.pmxWallpaperOccluded).toBe("0");
      expect(stage.dataset.pmxWallpaperPaused).toBe("0");
      expect(pauseSpy).not.toHaveBeenCalled();
      expect(loadSpy).not.toHaveBeenCalled();

      // 2. Sustained occlusion (>250ms) DOES pause; subsequent true -> false resumes at 0ms without load()
      await screen.rerender(<WallpaperStage store={store} occluded={true} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(OCCLUSION_HYSTERESIS_MS + 20);
      });
      expect(stage.dataset.pmxWallpaperOccluded).toBe("1");
      expect(stage.dataset.pmxWallpaperPaused).toBe("1");
      expect(pauseSpy).toHaveBeenCalledTimes(1);

      playSpy.mockClear();
      loadSpy.mockClear();
      await screen.rerender(<WallpaperStage store={store} occluded={false} />);
      expect(stage.dataset.pmxWallpaperOccluded).toBe("0");
      expect(stage.dataset.pmxWallpaperPaused).toBe("0");
      expect(playSpy).toHaveBeenCalledTimes(1);
      expect(loadSpy).not.toHaveBeenCalled();

      // 3. Hard immediate occlusion (e.g. minimize / lock-screen) pauses immediately at 0ms
      pauseSpy.mockClear();
      await screen.rerender(
        <WallpaperStage store={store} occluded={true} occludedImmediate={true} />,
      );
      expect(stage.dataset.pmxWallpaperOccluded).toBe("1");
      expect(stage.dataset.pmxWallpaperPaused).toBe("1");
      expect(pauseSpy).toHaveBeenCalledTimes(1);
    } finally {
      store.dispose();
      playSpy.mockRestore();
      pauseSpy.mockRestore();
      loadSpy.mockRestore();
    }
  });

  it("keeps video layer opaque across transient emptied/abort/stalled events and restores WebWallGL across webglcontextlost without black flash", async () => {
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const loadSpy = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});

    const store = createWallpaperStore({
      includeBuiltins: false,
      wallpapers: [
        makeVideoWallpaper("vid-emp", "http://127.0.0.1:47910/v1/wallpapers/media/vid-emp"),
      ],
      settings: { selectedId: "vid-emp", playing: true },
    });

    try {
      // 1. Transient emptied / abort / stalled must NOT drop video layer opacity to 0
      await using vidScreen = await render(<WallpaperStage store={store} />, { router: false });
      const video = vidScreen.container.querySelector("video")!;
      const layer = vidScreen.container.querySelector<HTMLElement>(".pmx-wp-stage__video-layer")!;
      Object.defineProperty(video, "readyState", { value: 4, configurable: true });
      await act(() => {
        video.dispatchEvent(new Event("playing"));
      });
      expect(layer.style.opacity).toBe("1");

      await act(() => {
        video.dispatchEvent(new Event("emptied"));
        video.dispatchEvent(new Event("abort"));
        video.dispatchEvent(new Event("stalled"));
      });
      expect(layer.style.opacity).toBe("1");

      // 2. WebWallGLStageCanvas handles webglcontextlost (preventDefault + hides black buffer over opaque gradient) & webglcontextrestored
      await using glScreen = await render(
        <WebWallGLStageCanvas
          sceneIndex={0}
          themeMode="dark"
          paused={false}
          fpsLimit={30}
          audioReactive={false}
          speed={1}
          intensity={1}
          tintHex="#38bdf8"
          parallaxEnabled={false}
        />,
        { router: false },
      );
      const glWrapper = glScreen.container.querySelector<HTMLElement>(
        '[data-pmx-webwallgl-stage="1"]',
      )!;
      const canvas = glScreen.container.querySelector("canvas")!;
      expect(glWrapper.style.background).toContain("linear-gradient");
      expect(canvas.dataset.pmxWebwallglContextLost).toBe("0");

      const lostEvent = new Event("webglcontextlost", { cancelable: true });
      await act(() => {
        canvas.dispatchEvent(lostEvent);
      });
      expect(lostEvent.defaultPrevented).toBe(true);
      expect(canvas.dataset.pmxWebwallglContextLost).toBe("1");
      expect(canvas.style.opacity).toBe("0");

      await act(() => {
        canvas.dispatchEvent(new Event("webglcontextrestored"));
      });
      expect(canvas.dataset.pmxWebwallglContextLost).toBe("0");
      expect(canvas.style.opacity).toBe("1");
    } finally {
      store.dispose();
      playSpy.mockRestore();
      pauseSpy.mockRestore();
      loadSpy.mockRestore();
    }
  });
});
