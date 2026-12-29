import { useOptionalPrismuxConnection } from "../../prismux/PrismuxRuntimeProvider";
import {
  pluginStatusHook,
  useInstalledPlugins,
  watchActivePlugin,
} from "../../prismux/settings/plugins/pluginStatusStore";
import type { MascotCatalogEntry } from "./composerMascotHarness";
import type { MascotPluginConfig } from "./composerMascotConfig";

export const COMPOSER_MASCOTS_PLUGIN_ID = "composer-mascots";
export const COMPOSER_MASCOT_CONFIG_CHANGED_EVENT = "prismux:composer-mascot-config-changed";

interface MascotManifest {
  readonly pluginVersion?: string;
  readonly defaultHarnessId?: string;
  readonly mascots: ReadonlyArray<MascotCatalogEntry>;
  readonly config?: Partial<MascotPluginConfig>;
}

// 多个分屏和设置卡片共享一次清单读取。没有活动插件时不注册配置监听，也不启动轮询。
const useMascotManifest = pluginStatusHook<MascotManifest | null>(
  async (daemon, signal) => {
    const response = await daemon.requestJson<Partial<MascotManifest> & { readonly ok?: boolean }>(
      `/v1/plugins/runtime/${COMPOSER_MASCOTS_PLUGIN_ID}/manifest`,
      { signal },
    );
    if (!response?.ok || !Array.isArray(response.mascots)) return null;
    return { ...response, mascots: response.mascots };
  },
  null,
  (reload, update) => {
    const onChange = (event: Event) => {
      const config = (event as CustomEvent<{ readonly config?: MascotPluginConfig }>).detail
        ?.config;
      if (!config) return reload();
      update((current) => current && { ...current, config });
    };
    window.addEventListener(COMPOSER_MASCOT_CONFIG_CHANGED_EVENT, onChange);
    return () => window.removeEventListener(COMPOSER_MASCOT_CONFIG_CHANGED_EVENT, onChange);
  },
  watchActivePlugin(COMPOSER_MASCOTS_PLUGIN_ID),
);

export function useComposerMascotPlugin(hidden = false) {
  const connection = useOptionalPrismuxConnection();
  const daemon = !hidden && connection?.daemonInfo.ready ? connection.daemon : undefined;
  const { status: installed } = useInstalledPlugins(daemon, { passive: true });
  const plugin = installed?.find(
    (item) =>
      item.manifest.id === COMPOSER_MASCOTS_PLUGIN_ID &&
      item.enabled === true &&
      item.mounted === true,
  );
  const { status: manifest } = useMascotManifest(plugin ? daemon : undefined, {
    version: plugin?.manifest.version,
    passive: true,
  });
  if (!daemon || !plugin || !manifest) return null;
  return {
    daemon,
    manifest,
    version: manifest.pluginVersion ?? plugin.manifest.version ?? "0",
  };
}

export type ActiveComposerMascotPlugin = NonNullable<ReturnType<typeof useComposerMascotPlugin>>;
