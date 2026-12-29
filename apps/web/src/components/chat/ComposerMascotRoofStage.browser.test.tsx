import { GTProvider } from "gt-react";
import { describe, expect, it, vi } from "vite-plus/test";
import { act, fakeTimers, render } from "../../../test/render";
import { PRISMUX_PLUGINS_CHANGED_EVENT } from "../../prismux/settings/plugins/pluginStatusStore";
import { ComposerMascotRoofStage } from "./ComposerMascotRoofStage";
import {
  COMPOSER_MASCOT_CONFIG_CHANGED_EVENT,
  useComposerMascotPlugin,
} from "./useComposerMascotPlugin";

const state = vi.hoisted(() => ({
  daemon: { requestJson: vi.fn() },
  occluded: false,
}));

vi.mock("~/prismux/PrismuxRuntimeProvider", async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (notify: () => void) => {
    window.addEventListener("mascot-visibility", notify);
    return () => window.removeEventListener("mascot-visibility", notify);
  };
  return {
    useOptionalPrismuxConnection: () => ({ daemon: state.daemon, daemonInfo: { ready: true } }),
    usePrismuxOccluded: () => useSyncExternalStore(subscribe, () => state.occluded),
  };
});

const active = {
  enabled: true,
  mounted: true,
  manifest: { id: "composer-mascots", version: "1.0" },
};
const manifest = {
  ok: true,
  mascots: [{ harnessId: "claude", status: "ready", displayName: "Claude", hasAtlas: true }],
  config: { enabled: true, seasonalInteractionEnabled: false },
};

function Probe({ showStage = false }: { readonly showStage?: boolean }) {
  const plugin = useComposerMascotPlugin();
  if (!plugin || plugin.manifest.config?.enabled === false) return null;
  if (!showStage) return <output>{plugin.version}</output>;
  return (
    <ComposerMascotRoofStage
      plugin={plugin}
      providerStatus={null}
      driverKind="claudeAgent"
      instanceId="claudeAgent"
      isWorking={false}
      isWaiting={false}
      hasTopDrawerOverlap={false}
      latestRunId={null}
      latestRunStatus={null}
      promptLength={0}
      promptActive={false}
      hidden={false}
    />
  );
}

describe("输入栏伴宠", () => {
  it("分屏共享清单，未安装、关闭、未挂载及卸载时均不访问插件路由", async () => {
    let plugins: Array<typeof active> = [];
    const requests = state.daemon.requestJson
      .mockReset()
      .mockImplementation(async (path: string) => {
        if (path === "/v1/plugins/installed") return { plugins };
        return manifest;
      });
    const refresh = async (items: Array<typeof active>) => {
      plugins = items;
      await act(() => {
        window.dispatchEvent(new Event(PRISMUX_PLUGINS_CHANGED_EVENT));
      });
    };
    await using screen = await render(
      <>
        <Probe />
        <Probe />
      </>,
      { router: false },
    );
    await refresh([{ ...active, enabled: false }]);
    await refresh([{ ...active, mounted: false }]);
    expect(screen.container.children).toHaveLength(0);
    expect(requests.mock.calls.map(([url]) => url)).toEqual(Array(3).fill("/v1/plugins/installed"));
    await refresh([active]);
    expect(screen.container.querySelectorAll("output")).toHaveLength(2);
    expect(requests.mock.calls.filter(([url]) => url.endsWith("/manifest"))).toHaveLength(1);
    for (const enabled of [false, true]) {
      await act(() => {
        window.dispatchEvent(
          new CustomEvent(COMPOSER_MASCOT_CONFIG_CHANGED_EVENT, {
            detail: { config: { enabled } },
          }),
        );
      });
      expect(screen.container.children).toHaveLength(enabled ? 2 : 0);
    }
    await refresh([]);
    expect(screen.container.children).toHaveLength(0);
    expect(requests.mock.calls.filter(([url]) => url.endsWith("/manifest"))).toHaveLength(1);
  });

  it("同版本清单第一次失败，插件中心刷新后两处分屏只重试一次", async () => {
    let attempts = 0;
    state.daemon.requestJson.mockReset().mockImplementation(async (path: string) => {
      if (path === "/v1/plugins/installed") return { plugins: [active] };
      if (++attempts === 1) throw new Error("offline");
      return manifest;
    });
    await using screen = await render(
      <>
        <Probe />
        <Probe />
      </>,
      { router: false },
    );
    expect(attempts).toBe(1);
    expect(screen.container.children).toHaveLength(0);
    await act(() => {
      window.dispatchEvent(new Event(PRISMUX_PLUGINS_CHANGED_EVENT));
    });
    expect(attempts).toBe(2);
    expect(screen.container.querySelectorAll("output")).toHaveLength(2);
  });

  it("恢复前台时先确认插件仍已挂载，忽略后台被停用的伴宠", async () => {
    using hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const recheck = Promise.withResolvers<{ plugins: Array<typeof active> }>();
    const requests = state.daemon.requestJson
      .mockReset()
      .mockResolvedValueOnce({ plugins: [active] })
      .mockResolvedValueOnce(manifest)
      .mockReturnValueOnce(recheck.promise);
    await using screen = await render(<Probe />, { router: false });
    expect(screen.container.querySelector("output")?.textContent).toBe("1.0");
    for (const value of [true, false]) {
      hidden.mockReturnValue(value);
      await act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
    }
    expect(requests.mock.calls.map(([url]) => url)).toEqual([
      "/v1/plugins/installed",
      "/v1/plugins/runtime/composer-mascots/manifest",
      "/v1/plugins/installed",
    ]);
    await act(() => {
      recheck.resolve({ plugins: [{ ...active, mounted: false }] });
    });
    expect(screen.container.children).toHaveLength(0);
    expect(requests).toHaveBeenCalledTimes(3);
  });

  it("遮挡期间完全停止 Canvas 绘制，恢复时从原帧续播", async () => {
    const sheet = document.createElement("canvas");
    sheet.width = 480;
    sheet.height = 720;
    const dataUrl = sheet.toDataURL();
    state.daemon.requestJson.mockReset().mockImplementation(async (path: string) => {
      if (path === "/v1/plugins/installed") return { plugins: [active] };
      if (path.endsWith("/manifest")) return manifest;
      return { ok: true, dataUrl };
    });
    const occlude = async (value: boolean) => {
      state.occluded = value;
      await act(() => {
        window.dispatchEvent(new Event("mascot-visibility"));
      });
    };
    using _timers = fakeTimers();
    using _focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    using frames = vi.spyOn(CanvasRenderingContext2D.prototype, "drawImage");
    state.occluded = false;
    await using screen = await render(
      <GTProvider locale="zh" translations={{}}>
        <Probe showStage />
      </GTProvider>,
      { router: false },
    );
    await expect.poll(() => screen.container.querySelector("canvas")).not.toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(700));
    const count = frames.mock.calls.length;
    const lastColumn = frames.mock.calls.at(-1)?.[1];
    expect(count).toBeGreaterThan(1);
    expect(lastColumn).toBeGreaterThan(0);
    await occlude(true);
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(frames.mock.calls).toHaveLength(count);
    await occlude(false);
    expect(frames.mock.calls.at(-1)?.[1]).toBe(lastColumn);
    await act(() => vi.advanceTimersByTimeAsync(700));
    expect(frames.mock.calls.length).toBeGreaterThan(count);
  });
});
